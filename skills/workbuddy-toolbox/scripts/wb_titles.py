# -*- coding: utf-8 -*-
"""WorkBuddy 工具箱 · AI 会话批量命名引擎（wb_titles.py）。

只依赖 Python 标准库（兼容 Python 3.8+），严禁反向 import wb_toolbox。
所有对外函数返回可 JSON 序列化的 dict，不向 Web 服务抛未捕获异常。
"""
from __future__ import unicode_literals

import contextlib
import copy
import datetime as _dt
import glob
import hashlib
import inspect
import json
import os
import re
import secrets
import sqlite3
import threading
import time
import unicodedata
from collections import deque

_HOOKS = {}
_STATE_LOCK = threading.RLock()
_MODEL_CACHE_TTL = 20.0
_MODEL_CACHE = {}

_TZ8 = _dt.timezone(_dt.timedelta(hours=8))
PREFIX_RE = re.compile(r"^\s*[（(]\d+[)）]\s*")
FORK_DEFAULT_RE = re.compile(r"^\s*[（(]\d+[)）](?:\s+|$)")
UNSUPPORTED_ORIGINS = frozenset(("genie", "personal-cloudagents", "enterprise-cloudagents"))
WEEKDAY_CN = ("周一", "周二", "周三", "周四", "周五", "周六", "周日")


class _TitleError(Exception):
    def __init__(self, code, message):
        self.code = code
        self.message = message
        super(_TitleError, self).__init__(message)


def _err(code, message):
    msg = str(message or code)
    d = {"ok": False, "error": {"code": str(code), "message": msg}, "report": msg}
    d.setdefault("reason", msg)
    return d


def _safe(fn):
    def wrapper(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except _TitleError as e:
            return _err(e.code, e.message)
        except Exception as e:  # noqa: BLE001
            code = getattr(e, "code", None) or "TITLES_INTERNAL_ERROR"
            msg = getattr(e, "message", None) or str(e) or e.__class__.__name__
            return _err(code, msg)
    wrapper.__name__ = getattr(fn, "__name__", "wrapped")
    return wrapper


def _now_ms():
    return int(time.time() * 1000)


def _iso_now():
    return _dt.datetime.now(_TZ8).isoformat()


def _to_ms(v):
    if v is None or v == "":
        return None
    try:
        if isinstance(v, (int, float)):
            f = float(v)
        else:
            s = str(v).strip()
            if not s:
                return None
            if re.match(r"^-?\d+(\.\d+)?$", s):
                f = float(s)
            else:
                return None
        if abs(f) < 1e11 and f > 0:
            f *= 1000.0
        return int(f)
    except Exception:  # noqa: BLE001
        return None


def _dt8(ms):
    if not ms:
        return None
    try:
        return _dt.datetime.fromtimestamp(ms / 1000.0, _TZ8)
    except Exception:  # noqa: BLE001
        return None


def title_hash(title, custom_title):
    s = (title or "") + "\x00" + ("<NULL>" if custom_title is None else str(custom_title))
    return hashlib.sha256(s.encode("utf-8")).hexdigest()[:24]


def configure(hooks):
    global _HOOKS
    if isinstance(hooks, dict):
        _HOOKS.update(hooks)
    return True


def _hook(name, default=None, *args, **kwargs):
    h = _HOOKS.get(name, default)
    if h is None:
        return None
    if callable(h):
        if args or kwargs:
            # 只在签名确实不接受传入参数时才降级无参调用；函数体内部的 TypeError 绝不重调两次
            try:
                sig = inspect.signature(h)
            except (ValueError, TypeError):
                sig = None
            if sig is not None:
                try:
                    sig.bind(*args, **kwargs)
                except TypeError:
                    try:
                        sig.bind()
                    except TypeError:
                        pass
                    else:
                        try:
                            return h()
                        except Exception:  # noqa: BLE001
                            return None
        try:
            return h(*args, **kwargs)
        except Exception:  # noqa: BLE001
            return None
    return h


def workbuddy_root():
    v = _hook("workbuddy_root")
    return v or os.environ.get("WORKBUDDY_CONFIG_DIR") or os.path.join(os.path.expanduser("~"), ".workbuddy")


def data_dir():
    v = _hook("data_dir")
    return v or os.environ.get("WORKBUDDY_TOOLBOX_DIR") or os.path.join(workbuddy_root(), "toolbox")


def db_file():
    v = _hook("db_file")
    return v or os.environ.get("WORKBUDDY_TOOLBOX_DB") or os.path.join(workbuddy_root(), "workbuddy.db")


def projects_dir():
    v = _hook("projects_dir")
    return v or os.environ.get("WORKBUDDY_TOOLBOX_PROJECTS") or os.path.join(workbuddy_root(), "projects")


def backups_dir():
    v = _hook("backups_dir")
    return v or os.path.join(data_dir(), "backups")


def lineage_db():
    v = _hook("lineage_db")
    return v or os.environ.get("WORKBUDDY_LINEAGE_DB") or os.path.join(data_dir(), "lineage.db")


def edge_sync_db():
    v = _hook("edge_sync_db")
    return v or os.path.join(workbuddy_root(), "edge-sync-mapping-v4.db")


def _current_uid():
    uid = _hook("current_uid")
    return str(uid) if uid else ""


def _client_running():
    """写库门禁专用：探测异常或未注入 hook 时保守视为可能在运行（返回 True）。"""
    h = _HOOKS.get("client_running")
    if callable(h):
        try:
            return bool(h())
        except Exception:  # noqa: BLE001
            return True
    return bool(h) if isinstance(h, bool) else True


def _is_live_deleted_at(val):
    """与全局 LIVE_SQL 对齐：NULL / 空串 / -1（含字符串 '-1'）均视为未软删。"""
    return val is None or val == "" or val == -1 or val == "-1"


_LIVE_SQL_FRAG = "(deleted_at IS NULL OR CAST(deleted_at AS TEXT) IN ('', '-1'))"


def _safe_truncate_title(s, max_len):
    """码点安全截断：剥离尾部残留分隔符、孤立 ZWJ、组合附加符与未配对区域指示符（不写半个国旗/残缺表情）。"""
    s = str(s or "")[:max(1, int(max_len or 1))]
    while s:
        ch = s[-1]
        if (ch in "｜·-:：,，、/| \t\n\r" or ch == "\u200b" or ch == "\u200d"
                or ch in ("\ufe0e", "\ufe0f") or unicodedata.combining(ch)):
            s = s[:-1]
            continue
        break
    # 区域指示符（国旗 emoji 半枚）：尾部连续 RI 数为奇数时去掉最后一个孤立 RI
    ri_cnt = 0
    for ch in reversed(s):
        if "\U0001f1e6" <= ch <= "\U0001f1ff":
            ri_cnt += 1
        else:
            break
    if ri_cnt % 2 == 1:
        s = s[:-1]
        while s and (s[-1] == "\u200d" or unicodedata.combining(s[-1])):
            s = s[:-1]
    return s


def _invalidate_insights():
    _hook("invalidate_insights")


def _sqlite_ro_uri(path):
    """生成 RFC 3986 安全的 SQLite 只读 URI（完整转义 %/?/# 与非 ASCII 路径字符）。"""
    from urllib.parse import quote
    p = os.path.abspath(str(path)).replace("\\", "/")
    return "file:" + quote(p, safe="/:") + "?mode=ro"


def _connect_ro(path):
    return sqlite3.connect(_sqlite_ro_uri(path), uri=True, timeout=5)


def _connect_rw(path):
    con = sqlite3.connect(path, timeout=5)
    con.isolation_level = None
    return con


# ---------------------------------------------------------------------------
# 积木模板引擎（移植自 titles-a-data.js）
# ---------------------------------------------------------------------------
def _b(t, v=None):
    d = {"t": t}
    if v is not None:
        d["v"] = v
    return d


BLOCK_TYPES = [
    {"t": "date", "label": "日期", "hint": "如 12-29"},
    {"t": "time", "label": "时间", "hint": "如 08:00"},
    {"t": "slot", "label": "星期/时段", "hint": "如 周一早"},
    {"t": "project", "label": "项目名", "hint": "如 工具箱"},
    {"t": "family", "label": "主题组名", "hint": "如 签到插件"},
    {"t": "summary", "label": "内容概括", "hint": "AI 读内容总结的主题"},
    {"t": "seq", "label": "分支序号", "hint": "如 分支2"},
    {"t": "status", "label": "完成状态", "hint": "已完成 / 进行中"},
    {"t": "result", "label": "执行结果", "hint": "如 已领3张（需能读到结果）"},
    {"t": "text", "label": "固定文字", "hint": "自己写几个字"},
    {"t": "sep", "label": "分隔符", "hint": "如 ｜ 或 ·"},
    {"t": "result-sep", "label": "可选分隔", "hint": "有执行结果时才显示 ·"},
]

TEMPLATES = [
    {"id": "t-date-topic", "name": "日期 + 内容", "builtin": True, "desc": "最清爽，一眼看到哪天干了啥",
     "blocks": [_b("date"), _b("sep", "｜"), _b("summary")]},
    {"id": "t-proj-date", "name": "项目 + 日期 + 内容", "builtin": True, "desc": "项目多的时候不容易混",
     "blocks": [_b("project"), _b("sep", "·"), _b("date"), _b("sep", "｜"), _b("summary")]},
    {"id": "t-topic-first", "name": "内容在前，日期在后", "builtin": True, "desc": "搜关键词时第一眼就看到重点",
     "blocks": [_b("summary"), _b("sep", " · "), _b("date")]},
    {"id": "t-family", "name": "一族分支好区分", "builtin": True, "desc": "同组共用一个简称，后半段写各支差异",
     "blocks": [_b("date"), _b("sep", "｜"), _b("family"), _b("sep", "·"), _b("summary")]},
    {"id": "t-short", "name": "极简无日期", "builtin": True, "desc": "只要短短的内容名，不带时间",
     "blocks": [_b("summary")]},
    {"id": "t-precise", "name": "精确到日期和时分", "builtin": True, "desc": "同一天聊几次/跑几次也能分清",
     "blocks": [_b("date"), _b("text", " "), _b("time"), _b("sep", "｜"), _b("summary")]},
    {"id": "t-status", "name": "完成状态打头", "builtin": True, "desc": "先看哪些搞定了、哪些还在进行",
     "blocks": [_b("status"), _b("sep", "｜"), _b("date"), _b("text", " "), _b("summary")]},
    {"id": "t-slot", "name": "日期 + 星期时段", "builtin": True, "desc": "按上午、下午、晚上找更自然",
     "blocks": [_b("date"), _b("text", " "), _b("slot"), _b("sep", "｜"), _b("summary")]},
    {"id": "t-bracket", "name": "【项目】括号风", "builtin": True, "desc": "整齐的括号标签，适合归档党",
     "blocks": [_b("text", "【"), _b("project"), _b("text", "】"), _b("text", " "), _b("date"), _b("text", " "), _b("summary")]},
    {"id": "t-auto-log", "name": "定时任务打卡风", "builtin": True, "desc": "给每天自动运行的任务专用",
     "blocks": [_b("date"), _b("text", " "), _b("time"), _b("sep", "｜"), _b("family"), _b("result-sep"), _b("result")]},
    # 第三轮扩充：更多排布与组合（共 24 套内置模板）
    {"id": "t-topic-date-pipe", "name": "内容在前 · 日期收尾", "builtin": True, "desc": "内容概括 ｜ 日期（内容打头、日期收尾）",
     "blocks": [_b("summary"), _b("sep", "｜"), _b("date")]},
    {"id": "t-proj-topic", "name": "项目 + 内容（无日期）", "builtin": True, "desc": "项目名 ｜ 内容概括，不带日期最干净",
     "blocks": [_b("project"), _b("sep", "｜"), _b("summary")]},
    {"id": "t-topic-proj", "name": "内容 + 项目后缀", "builtin": True, "desc": "内容概括 · 项目名（项目放后面）",
     "blocks": [_b("summary"), _b("sep", "·"), _b("project")]},
    {"id": "t-date-proj-topic", "name": "日期 + 项目 + 内容", "builtin": True, "desc": "日期 ｜ 项目 · 内容，项目归属一目了然",
     "blocks": [_b("date"), _b("sep", "｜"), _b("project"), _b("sep", "·"), _b("summary")]},
    {"id": "t-bracket-topic", "name": "【项目】直接跟内容", "builtin": True, "desc": "【项目】内容（括号后直接接内容）",
     "blocks": [_b("text", "【"), _b("project"), _b("text", "】"), _b("summary")]},
    {"id": "t-family-topic", "name": "组名 + 各支内容", "builtin": True, "desc": "主题组名 ｜ 本支具体内容（分叉多用）",
     "blocks": [_b("family"), _b("sep", "｜"), _b("summary")]},
    {"id": "t-seq-family", "name": "组名分支 + 序号", "builtin": True, "desc": "主题组 · 序号 ｜ 内容（多支分叉编号）",
     "blocks": [_b("family"), _b("sep", "·"), _b("seq"), _b("sep", "｜"), _b("summary")]},
    {"id": "t-seq-summary", "name": "序号 + 内容", "builtin": True, "desc": "序号 · 内容概括（批量分支好数）",
     "blocks": [_b("seq"), _b("sep", "·"), _b("summary")]},
    {"id": "t-status-summary", "name": "状态 + 内容（无日期）", "builtin": True, "desc": "完成/待确认 ｜ 内容概括，不带日期",
     "blocks": [_b("status"), _b("sep", "｜"), _b("summary")]},
    {"id": "t-time-summary", "name": "时分 + 内容", "builtin": True, "desc": "HH:MM ｜ 内容概括（无日期，按时间排）",
     "blocks": [_b("time"), _b("sep", "｜"), _b("summary")]},
    {"id": "t-topic-time", "name": "内容 + 时分", "builtin": True, "desc": "内容概括 · HH:MM（当天聊几场很顺手）",
     "blocks": [_b("summary"), _b("sep", "·"), _b("time")]},
    {"id": "t-date-result", "name": "日期 + 内容 + 结果", "builtin": True, "desc": "日期 ｜ 内容 · 结果（有结果才显示）",
     "blocks": [_b("date"), _b("sep", "｜"), _b("summary"), _b("result-sep"), _b("result")]},
    {"id": "t-proj-status-topic", "name": "项目 + 状态 + 内容", "builtin": True, "desc": "项目 · 状态 ｜ 内容概括",
     "blocks": [_b("project"), _b("sep", "·"), _b("status"), _b("sep", "｜"), _b("summary")]},
    {"id": "t-bracket-date-topic", "name": "【日期】直接跟内容", "builtin": True, "desc": "【日期】内容（日期框起来打头）",
     "blocks": [_b("text", "【"), _b("date"), _b("text", "】"), _b("summary")]},
]

STYLE_OPTIONS = ("clean", "action", "plain", "minimal", "detail", "lively")
STYLE_LABELS = {
    "clean": "简洁清晰", "action": "动作结果", "plain": "直白记事",
    "minimal": "极简短语", "detail": "信息完整", "lively": "自然口语",
}
STYLE_SYS_HINTS = {
    "clean": "自然、清楚的短名词/动宾短语（4~12字），去掉「帮我」「关于」「如何」等客套词，不啰嗦。",
    "action": "优先用「动词+对象」或「动作+结果」的短语（如「修复切号401」「联调比价脚本」），突出做了什么、解决了什么。",
    "plain": "用直白的大白话说明这件事本身（如「排查库存对账问题」「美团领券设置」），少用抽象术语和修饰。",
    "minimal": "极度精炼，只保留最核心的2~4个词（总长4~8字），删掉一切可省的修饰词、介词和语气词。",
    "detail": "信息更完整，保留对象、场景或关键约束（8~18字，如「切号401预检失败修复」「Mac登录态同步排查」），仍不加句号。",
    "lively": "像人随手起的名字一样自然口语、好懂（如「签到和定时任务排查」「切号401怎么修」），不要公文腔。",
}
_PREVIEW_STYLE_MAP = {
    "签到接口与定时排障": {
        "clean": "签到与定时排障", "action": "排障签到接口", "plain": "排查签到和定时问题",
        "minimal": "签到排障", "detail": "签到接口联调与定时任务排障", "lively": "签到和定时任务排查",
    },
    "签到与任务联调": {
        "clean": "签到与任务联调", "action": "联调签到任务", "plain": "联调签到和自动任务",
        "minimal": "签到联调", "detail": "每日签到与自动任务接口联调", "lively": "签到和任务联调一下",
    },
    "切号401预检修复": {
        "clean": "切号 401 修复", "action": "修复切号401报错", "plain": "修好切号报401的问题",
        "minimal": "切号修复", "detail": "切号401预检失败问题修复", "lively": "切号401怎么修",
    },
    "切号401": {
        "clean": "切号 401 预检", "action": "预检切号401", "plain": "预检切号401报错",
        "minimal": "切号预检", "detail": "切号401状态预检核对", "lively": "看看切号401",
    },
    "美团定时领券": {
        "clean": "美团定时领券", "action": "配置美团自动领券", "plain": "设置每天自动领美团券",
        "minimal": "美团领券", "detail": "美团每日定时自动领券配置", "lively": "每天自动领美团券",
    },
}


def _style_preview_summary(text, style):
    """仅用于预览占位短语的确定性风格变换；正式 AI 归纳由提示词按 style 生成后再走模板拼装。"""
    s = str(text or "").strip()
    st = style if style in STYLE_OPTIONS else "clean"
    if not s:
        return s
    hit = _PREVIEW_STYLE_MAP.get(s)
    if hit and st in hit:
        return hit[st]
    if st == "clean":
        return s
    core = re.sub(r"^(帮我|请帮我|请问|我想|我要|关于)", "", s).strip(" ，。:：") or s
    if st == "minimal":
        core = re.sub(r"(进行|相关|一下|的|了)", "", core)
        return core[:8] or s[:8]
    if st == "detail":
        return s[:20]
    if st == "action":
        m = re.match(r"^(.{2,14}?)(修复|排障|优化|开发|实现|联调)$", core)
        if m and core[:1] not in ("修", "排", "优", "开", "实", "联", "测", "检"):
            return m.group(2) + m.group(1)
        return core[:14]
    if st == "plain":
        return re.sub(r"[【】\[\]]", "", core)[:14] or core[:14]
    return core[:14]


_BUILTIN_TPL_MAP = {t["id"]: t for t in TEMPLATES}
_ALLOWED_BLOCK_T = frozenset(x["t"] for x in BLOCK_TYPES)


def clean_prefix(t):
    s = str(t or "")
    while True:
        m = PREFIX_RE.match(s)
        if not m:
            break
        s = s[m.end():]
    return s.strip()


def _opt(opts, *names, **kw):
    default = kw.get("default")
    opts = opts or {}
    for n in names:
        if n in opts and opts[n] is not None:
            return opts[n]
    return default


def _raw_value_for_block(bk, it, opts):
    rule_only = bool(_opt(opts, "rule_only", "ruleOnly", default=False))
    t = bk.get("t")
    if t == "date":
        return it.get("date") or "12-29"
    if t == "time":
        return it.get("time") or "08:00"
    if t == "slot":
        m = {"上午": "早", "下午": "午", "晚上": "晚"}
        return (it.get("weekday") or "") + (m.get(it.get("slot"), it.get("slot")) or "")
    if t == "project":
        return it.get("proj") or "项目"
    if t == "family":
        return it.get("familyName") or it.get("family_name") or it.get("proj") or "对话"
    if t == "summary":
        kind = it.get("kind")
        if kind == "auto" and rule_only:
            return it.get("ruleTopic") or it.get("rule_topic") or "自动任务"
        if kind == "fork" and rule_only:
            seq = it.get("forkSeq") or it.get("fork_seq") or 1
            rt = it.get("ruleTopic") or it.get("rule_topic") or clean_prefix(it.get("title"))[:12] or "分支"
            return str(rt) + "分支" + str(seq)
        return (it.get("summary") or it.get("topic") or it.get("short")
                or clean_prefix(it.get("title"))[:12])
    if t == "seq":
        return "主对话" if it.get("kind") == "root" else ("分支" + str(it.get("forkSeq") or it.get("fork_seq") or 1))
    if t == "status":
        return "已完成" if it.get("done") else "进行中"
    if t == "result":
        cr = _opt(opts, "cloud_result", "cloudResult", default=False)
        return (it.get("result") or "") if cr else ""
    if t == "text":
        return bk.get("v") or ""
    return ""


def build_from_blocks(blocks, it, opts=None):
    opts = opts or {}
    units = []
    for bk in (blocks or []):
        t = bk.get("t")
        if t == "result-sep":
            units.append({"kind": "optsep", "text": "·"})
        elif t == "sep":
            units.append({"kind": "sep", "text": bk.get("v") if bk.get("v") is not None else "·"})
        else:
            val = _raw_value_for_block(bk, it, opts)
            if val != "" and val is not None:
                units.append({"kind": "val", "text": str(val), "isSummary": t == "summary", "t": t})

    def normalize_units(lst):
        out = []
        for u in lst:
            u = dict(u)
            if u["kind"] == "sep":
                if not out:
                    continue
                if out[-1]["kind"] == "sep":
                    prev_s, next_s = out[-1]["text"], u["text"]
                    out[-1]["text"] = (next_s if (prev_s.strip() and next_s.strip()) else (prev_s + next_s))
                else:
                    out.append(u)
            else:
                out.append(u)
        while out and out[-1]["kind"] == "sep":
            out.pop()
        return out

    clean = []
    for i, u in enumerate(units):
        if u["kind"] == "optsep":
            # 只在紧随其后的 result 块真实存在且非空时输出可选分隔符
            has_next_result = (i + 1 < len(units) and units[i + 1]["kind"] == "val"
                               and units[i + 1].get("t") == "result")
            if has_next_result:
                if not clean or clean[-1]["kind"] != "sep":
                    clean.append({"kind": "sep", "text": u["text"]})
            continue
        clean.append(u)
    clean = normalize_units(clean)

    max_len = _opt(opts, "max_len", "maxLen", default=28)
    try:
        max_len = int(max_len)
    except Exception:  # noqa: BLE001
        max_len = 28
    if max_len < 1:
        max_len = 28

    def join_now():
        s = "".join(c["text"] for c in clean)
        s = re.sub(r"\s{2,}", " ", s).strip()
        return s

    s = join_now()
    if len(s) > max_len and any(c.get("isSummary") for c in clean):
        # 预算优先级：summary 主题 > 核心文字 > 日期/项目等装饰块；放不下时优先省略装饰前缀/后缀块
        for drop_t in ("project", "date", "slot", "seq", "time"):
            if len(s) <= max_len:
                break
            clean = normalize_units([u for u in clean if not (u["kind"] == "val" and u.get("t") == drop_t)])
            s = join_now()

    summary_units = [c for c in clean if c.get("isSummary")]
    if len(s) > max_len and summary_units:
        target = summary_units[0]
        cur_len = len(target["text"])
        while len(s) > max_len and cur_len > 1:
            cur_len -= 1
            cand = re.sub(r"[，、·｜\s]+$", "", target["text"][:cur_len])
            target["text"] = cand if cand else target["text"][:cur_len]
            s = join_now()

    if len(s) > max_len:
        # 非 summary 块仍挤占空间时，按装饰优先顺序继续省略剩余非 summary 块，绝不让主题消失
        for drop_t in ("time", "slot", "seq", "date", "project", "family", "status"):
            if len(s) <= max_len:
                break
            clean = normalize_units([u for u in clean if not (u["kind"] == "val" and u.get("t") == drop_t)])
            s = join_now()
    # 无论长度循环是否已收敛，最终统一剥离尾部 ZWJ/孤立区域指示符/组合符与残留分隔符，确保总长 <= max_len
    s = _safe_truncate_title(s, max_len)
    return s


def format_text_tpl(s):
    mp = {"日期": "date", "时间": "time", "星期": "slot", "时段": "slot", "项目": "project", "项目名": "project",
          "组名": "family", "主题组": "family", "内容": "summary", "内容概括": "summary", "概括": "summary",
          "序号": "seq", "状态": "status", "结果": "result", "可选分隔": "result-sep", "结果分隔": "result-sep"}
    blocks = []

    def push_literal(text):
        if not text:
            return
        parts = [x for x in re.split(r"(｜|·| - |\s+)", text) if x != ""]
        for p in parts:
            if p in ("｜", "·", " - ") or re.match(r"^\s+$", p):
                blocks.append({"t": "sep", "v": " " if re.match(r"^\s+$", p) else p})
            else:
                blocks.append({"t": "text", "v": p})

    pattern = re.compile(r"\{(日期|时间|星期|时段|项目名|项目|组名|主题组|内容概括|内容|概括|序号|状态|结果|可选分隔|结果分隔)\}")
    last = 0
    for m in pattern.finditer(str(s or "")):
        push_literal(str(s)[last:m.start()])
        blocks.append({"t": mp[m.group(1)]})
        last = m.end()
    push_literal(str(s or "")[last:])
    return blocks


def blocks_to_text(blocks):
    label_to_token = {"date": "{日期}", "time": "{时间}", "slot": "{星期}", "project": "{项目}",
                      "family": "{组名}", "summary": "{内容}", "seq": "{序号}", "status": "{状态}", "result": "{结果}"}
    out = []
    for bk in (blocks or []):
        t = bk.get("t")
        if t == "sep":
            out.append(bk.get("v") or "")
        elif t == "result-sep":
            out.append("{可选分隔}")
        elif t == "text":
            out.append(bk.get("v") or "")
        else:
            out.append(label_to_token.get(t, ""))
    return "".join(out)


# ---------------------------------------------------------------------------
# 默认策略与持久化（读取绝不写盘）
# ---------------------------------------------------------------------------
DEFAULT_SHARED_GROUP_ID = "grp-57b81d65c5e2"

DEFAULT_POLICY = {
    "id": "pol-daily",
    "name": "日常省心整理",
    "builtin": True,
    "scope": "smart",
    "group_id": "",
    "project": "workbuddy-toolbox",
    "family_group": "",
    "family_root_sid": "",
    "protect_manual": True,
    "skip_empty": True,
    "tpl_id": "t-date-topic",
    "custom_blocks": None,
    "sep_override": "",
    "style": "clean",
    "max_len": 28,
    "rule_only": False,
    "model_ids": ["hy4.1-flash", "glm-5.3-flash"],
    "cost_cap": "free",
    "fallback": "auto",
    "cloud_result": False,
    "sync_all_accounts": False,
    "replica_manual": "keep",
}

DEFAULT_POLICIES = [
    dict(DEFAULT_POLICY, id="pol-daily", name="日常省心整理", scope="smart", tpl_id="t-date-topic", max_len=28,
         model_ids=["hy4.1-flash", "glm-5.3-flash"], cost_cap="free"),
    dict(DEFAULT_POLICY, id="pol-fork-only", name="只整理分支乱名字", scope="family", tpl_id="t-family", max_len=30),
    dict(DEFAULT_POLICY, id="pol-bracket", name="【项目】括号归档风", scope="project", project="workbuddy-toolbox",
         tpl_id="t-bracket", max_len=32),
    dict(DEFAULT_POLICY, id="pol-auto", name="自动任务打卡命名", scope="auto", tpl_id="t-auto-log", rule_only=True,
         model_ids=[], max_len=30),
    dict(DEFAULT_POLICY, id="pol-short", name="极简内容短标题", scope="smart", tpl_id="t-short", max_len=22),
    dict(DEFAULT_POLICY, id="pol-topic-first", name="内容在前方便搜", scope="all", tpl_id="t-topic-first", max_len=28),
    dict(DEFAULT_POLICY, id="pol-sync-demo", name="全账号同步整理（预设）", scope="all",
         group_id=DEFAULT_SHARED_GROUP_ID, sync_all_accounts=True, tpl_id="t-proj-date"),
]


def _auto_title_master_switch():
    """全局「自动命名整理」总开关：True/False 表示宿主已接管，None 表示未注入 hook（兼容纯模块调用）。"""
    cb = _HOOKS.get("title_auto_enabled")
    if not callable(cb):
        return None
    try:
        return bool(cb())
    except Exception:  # noqa: BLE001
        return False


def _policy_sync_enabled(policy):
    """是否把改名同步到共享圈其他账号已有副本：由命名页「自动命名整理」总开关统一控制。"""
    master = _auto_title_master_switch()
    if master is not None:
        return bool(master and policy)
    return bool(policy and policy.get("id") == "pol-sync-demo" and policy.get("sync_all_accounts"))


def _normalize_policy(p):
    p = dict(p or {}) if isinstance(p, dict) else {}
    d = dict(DEFAULT_POLICY)
    out = dict(d)
    if p.get("id"):
        out["id"] = str(p["id"])[:80]
    if p.get("name"):
        out["name"] = str(p["name"]).strip()[:80] or d["name"]
    if "builtin" in p:
        out["builtin"] = bool(p["builtin"])
    # 全账号共享不再是独立 scope 类型：旧 scope="group" 统一归入「当前账号的全部对话」；
    # 「全部账号同步命名」只是共享专用策略（pol-sync-demo）上的一个勾选开关。
    raw_scope = p.get("scope", d["scope"])
    if raw_scope == "group":
        out["scope"] = "all"
    else:
        out["scope"] = raw_scope if raw_scope in ("smart", "project", "family", "auto", "all") else "smart"
    if out["id"] == "pol-sync-demo":
        out["group_id"] = str(p.get("group_id") or DEFAULT_SHARED_GROUP_ID).strip() or DEFAULT_SHARED_GROUP_ID
    else:
        out["group_id"] = ""
    for k in ("project", "family_group", "family_root_sid"):
        if k in p and p[k] is not None:
            out[k] = str(p[k])
    if "sep_override" in p and p["sep_override"] is not None:
        out["sep_override"] = re.sub(r"[\r\n\t\x00-\x1f]+", "", str(p["sep_override"]))[:8]
    for k in ("protect_manual", "skip_empty", "rule_only", "cloud_result"):
        if k in p:
            out[k] = bool(p[k])
    if out["id"] == "pol-sync-demo":
        out["sync_all_accounts"] = bool(p.get("sync_all_accounts", True))
    else:
        out["sync_all_accounts"] = False
    tpl_id = p.get("tpl_id") or d["tpl_id"]
    out["tpl_id"] = str(tpl_id)
    cb = p.get("custom_blocks")
    if isinstance(cb, list):
        clean_cb = []
        for bk in cb:
            if isinstance(bk, dict) and bk.get("t") in _ALLOWED_BLOCK_T:
                if bk["t"] in ("text", "sep"):
                    clean_cb.append({"t": bk["t"], "v": str(bk.get("v") or "")[:30]})
                else:
                    clean_cb.append({"t": bk["t"]})
        out["custom_blocks"] = clean_cb if clean_cb else None
    else:
        out["custom_blocks"] = None
    try:
        ml = int(p.get("max_len", d["max_len"]))
        out["max_len"] = max(6, min(200, ml))
    except Exception:  # noqa: BLE001
        out["max_len"] = 28
    mids = p.get("model_ids", p.get("modelIds", d["model_ids"]))
    if isinstance(mids, str):
        mids = [mids]
    out["model_ids"] = [str(x) for x in (mids or []) if str(x).strip()][:20]
    st = str(p.get("style", d["style"]) or "clean")
    out["style"] = st if st in STYLE_OPTIONS else "clean"
    cc = p.get("cost_cap", d["cost_cap"])
    out["cost_cap"] = cc if cc in ("free", "0.10", "0.15", "any") else "free"
    fb = p.get("fallback", d["fallback"])
    out["fallback"] = fb if fb in ("auto", "ask") else "auto"
    rm = p.get("replica_manual", d["replica_manual"])
    out["replica_manual"] = rm if rm in ("keep", "overwrite") else "keep"
    if p.get("uid"):
        out["uid"] = str(p["uid"])
    return out


def _policies_path():
    return os.path.join(data_dir(), "title-policies.json")


def _templates_path():
    return os.path.join(data_dir(), "title-templates.json")


def _read_json_file(path, default=None):
    try:
        if os.path.exists(path):
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            return data
    except Exception:  # noqa: BLE001
        pass
    return copy.deepcopy(default)


def _write_json_atomic(path, data):
    d = os.path.dirname(path)
    if d:
        os.makedirs(d, exist_ok=True)
    tmp = path + ".tmp-%d-%s" % (os.getpid(), secrets.token_hex(4))
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def _read_policy_doc():
    data = _read_json_file(_policies_path(), None)
    if not isinstance(data, dict):
        data = {}
    policies = data.get("policies")
    if not isinstance(policies, list) or not policies:
        policies = copy.deepcopy(DEFAULT_POLICIES)
    else:
        norm = []
        seen = set()
        for p in policies:
            if isinstance(p, dict):
                # 内存迁移（读取绝不写盘）：_normalize_policy 自动把旧 scope="group" 归一为 all，
                # 仅 pol-sync-demo 保留 sync_all_accounts 开关与 group_id 引用。
                np = _normalize_policy(p)
                if np["id"] not in seen:
                    seen.add(np["id"])
                    norm.append(np)
        policies = norm or copy.deepcopy(DEFAULT_POLICIES)
    mig = data.get("mig_sync")
    if not isinstance(mig, dict):
        mig = {}
    mig_clean = {
        "enabled": bool(mig.get("enabled")),
        "target_uids": [str(u) for u in (mig.get("target_uids") or []) if str(u or "").strip()],
        "updated_at": int(mig.get("updated_at") or 0),
    }
    cur_id = data.get("current_default_id") or "pol-daily"
    return {"policies": policies, "current_default_id": cur_id, "mig_sync": mig_clean}


def _write_policy_doc(doc):
    _write_json_atomic(_policies_path(), {
        "version": 1,
        "policies": doc["policies"],
        "current_default_id": doc.get("current_default_id") or "pol-daily",
        "mig_sync": doc.get("mig_sync") or {"enabled": False, "target_uids": [], "updated_at": 0},
    })


@_safe
def list_policies():
    doc = _read_policy_doc()
    return {
        "ok": True,
        "policies": doc["policies"],
        "current_default_id": doc["current_default_id"],
        "mig_sync": doc["mig_sync"],
    }


def _resolve_policy_from_spec(spec):
    spec = spec or {}
    if isinstance(spec.get("policy"), dict):
        return _normalize_policy(spec["policy"])
    doc = _read_policy_doc()
    pid = spec.get("policy_id")
    for p in doc["policies"]:
        if pid and p["id"] == pid:
            return _normalize_policy(p)
    for p in doc["policies"]:
        if p["id"] == doc["current_default_id"]:
            return _normalize_policy(p)
    return _normalize_policy(doc["policies"][0])


def _invalid_blocks_reason(raw_blocks):
    """显式入口校验用户提交的积木列表：返回 None 表示合法，否则返回原因字符串。"""
    if not isinstance(raw_blocks, list):
        return "积木 blocks 必须是数组"
    if not raw_blocks:
        return "积木 blocks 不能为空"
    for bk in raw_blocks:
        if not isinstance(bk, dict) or bk.get("t") not in _ALLOWED_BLOCK_T:
            return "积木包含非法类型（合法类型见 block_types）"
    return _invalid_blocks_empty_after_clean(raw_blocks)


def _invalid_blocks_empty_after_clean(raw_blocks):
    cleaned = _clean_blocks(raw_blocks)
    if not cleaned:
        return "没有有效的积木块"
    if any(isinstance(bk, dict) and bk.get("t") == "sep" and not str(bk.get("v") or "").strip()
           for bk in cleaned) and all(b.get("t") == "sep" for b in cleaned):
        return "模板不能只有空分隔符"
    return None


@_safe
def save_policy(payload):
    payload = payload or {}
    raw = payload.get("policy") or {}
    if isinstance(raw, dict) and "custom_blocks" in raw and raw.get("custom_blocks") is not None:
        cb_raw = raw.get("custom_blocks")
        if cb_raw != []:
            bad = _invalid_blocks_reason(cb_raw)
            if bad:
                return _err("INVALID_BLOCKS", "自定义积木无效：" + bad)
    pol = _normalize_policy(raw)
    with _STATE_LOCK:
        doc = _read_policy_doc()
        as_new = bool(payload.get("as_new")) or not raw.get("id")
        if as_new or not pol["id"]:
            pol["id"] = "pol-" + secrets.token_hex(4)
            pol["builtin"] = False
        else:
            # 编辑内置 id 时保留原 id 覆盖到列表；若不存在该 id 也直接插入
            if not any(p["id"] == pol["id"] for p in doc["policies"]):
                pol["builtin"] = False
        replaced = False
        new_list = []
        for p in doc["policies"]:
            if p["id"] == pol["id"]:
                new_list.append(pol)
                replaced = True
            else:
                new_list.append(p)
        if not replaced:
            new_list.append(pol)
        doc["policies"] = new_list
        if payload.get("set_default"):
            # 单次加锁写盘内同时完成新建/更新与设为默认（as_new=True 时也能把新生成的 pol.id 设为默认）
            doc["current_default_id"] = pol["id"]
        elif payload.get("current_id"):
            doc["current_default_id"] = str(payload["current_id"])
        _write_policy_doc(doc)
    return {"ok": True, "policy": pol, "policies": doc["policies"]}


@_safe
def delete_policy(pid):
    with _STATE_LOCK:
        doc = _read_policy_doc()
        kept = [p for p in doc["policies"] if p["id"] != str(pid)]
        if not kept:
            kept = [copy.deepcopy(DEFAULT_POLICIES[0])]
        doc["policies"] = kept
        if doc.get("current_default_id") == str(pid):
            doc["current_default_id"] = kept[0]["id"]
        _write_policy_doc(doc)
    return {"ok": True, "policies": kept}


@_safe
def reset_policies():
    with _STATE_LOCK:
        doc = _read_policy_doc()
        have = {p["id"] for p in doc["policies"]}
        pols = list(doc["policies"])
        for bp in DEFAULT_POLICIES:
            if bp["id"] not in have:
                pols.append(copy.deepcopy(bp))
        doc["policies"] = pols
        _write_policy_doc(doc)
    return {"ok": True, "policies": pols}


# ---------------------------------------------------------------------------
# 模板 CRUD 与预览
# ---------------------------------------------------------------------------
def _all_templates():
    builtin = copy.deepcopy(TEMPLATES)
    data = _read_json_file(_templates_path(), None)
    custom = []
    if isinstance(data, dict) and isinstance(data.get("custom"), list):
        for t in data["custom"]:
            if isinstance(t, dict) and t.get("id") and isinstance(t.get("blocks"), list):
                custom.append({
                    "id": str(t["id"]), "name": str(t.get("name") or "自定义模板")[:60],
                    "desc": str(t.get("desc") or "")[:120], "builtin": False,
                    "blocks": _clean_blocks(t["blocks"]),
                })
    return builtin, custom


def _clean_blocks(blocks):
    out = []
    for bk in (blocks or []):
        if isinstance(bk, dict) and bk.get("t") in _ALLOWED_BLOCK_T:
            if bk["t"] in ("text", "sep"):
                out.append({"t": bk["t"], "v": str(bk.get("v") if bk.get("v") is not None else "")[:30]})
            else:
                out.append({"t": bk["t"]})
    return out


@_safe
def list_templates():
    builtin, custom = _all_templates()
    return {"ok": True, "all": builtin + custom, "builtin": builtin, "custom": custom,
            "block_types": copy.deepcopy(BLOCK_TYPES)}


@_safe
def save_template(payload):
    tpl = (payload or {}).get("template") or {}
    if not isinstance(tpl, dict):
        raise _TitleError("INVALID_TEMPLATE", "模板内容格式不对")
    name = str(tpl.get("name") or "").strip()[:60]
    if not name:
        raise _TitleError("INVALID_TEMPLATE", "模板名字不能为空")
    if tpl.get("blocks") is not None and tpl.get("blocks") != []:
        bad_blocks = _invalid_blocks_reason(tpl.get("blocks"))
        if bad_blocks:
            return _err("INVALID_BLOCKS", "模板积木无效：" + bad_blocks)
    blocks = _clean_blocks(tpl.get("blocks"))
    if not blocks:
        raise _TitleError("INVALID_TEMPLATE", "模板至少放一个积木")
    with _STATE_LOCK:
        _b_list, custom = _all_templates()
        tid = str(tpl.get("id") or "")
        if not tid or tid in _BUILTIN_TPL_MAP:
            tid = "ctpl-" + secrets.token_hex(4)
            item = {"id": tid, "name": name, "desc": str(tpl.get("desc") or "")[:120], "builtin": False, "blocks": blocks}
            custom.append(item)
        else:
            item = {"id": tid, "name": name, "desc": str(tpl.get("desc") or "")[:120], "builtin": False, "blocks": blocks}
            replaced = False
            new_custom = []
            for c in custom:
                if c["id"] == tid:
                    new_custom.append(item)
                    replaced = True
                else:
                    new_custom.append(c)
            if not replaced:
                new_custom.append(item)
            custom = new_custom
        _write_json_atomic(_templates_path(), {"custom": custom})
    return {"ok": True, "template": item, "all": _all_templates()[0] + custom}


@_safe
def delete_template(tid):
    with _STATE_LOCK:
        _b_list, custom = _all_templates()
        new_custom = [c for c in custom if c["id"] != str(tid)]
        _write_json_atomic(_templates_path(), {"custom": new_custom})
    return {"ok": True, "all": _all_templates()[0] + new_custom}


def _policy_blocks(policy):
    blocks = policy.get("custom_blocks") or None
    if not blocks:
        tid = policy.get("tpl_id")
        tpl = _BUILTIN_TPL_MAP.get(tid)
        if tpl is None and tid:
            tpl = next((x for x in _all_templates()[1] if x.get("id") == tid), None)
        blocks = copy.deepcopy((tpl or TEMPLATES[0])["blocks"])
    else:
        blocks = copy.deepcopy(blocks)
    sep = re.sub(r"[\r\n\t\x00-\x1f]+", "", (policy.get("sep_override") or "").strip())[:8]
    if sep:
        for bk in blocks:
            if bk.get("t") == "sep":
                bk["v"] = sep
    return blocks


@_safe
def preview_template(payload):
    payload = payload or {}
    if payload.get("blocks"):
        bad_blocks = _invalid_blocks_reason(payload.get("blocks"))
        if bad_blocks:
            return _err("INVALID_BLOCKS", "预览积木无效：" + bad_blocks)
    blocks = _clean_blocks(payload.get("blocks") or TEMPLATES[0]["blocks"])
    opts = {
        "rule_only": bool(payload.get("rule_only")),
        "max_len": payload.get("max_len") or 28,
        "cloud_result": bool(payload.get("cloud_result")),
    }
    demo = [
        {"old": "(1) 开发workbuddy签到与快捷切换账号插件",
         "ctx": {"date": "12-21", "time": "09:40", "weekday": "周日", "slot": "上午", "proj": "工具箱",
                 "familyName": "签到插件", "summary": "签到接口与定时排障", "topic": "签到接口与定时排障",
                 "ruleTopic": "签到插件", "kind": "fork", "forkSeq": 1, "done": True, "result": "",
                 "title": "签到接口与定时排障"}},
        {"old": "(2) 开发workbuddy签到与快捷切换账号插件",
         "ctx": {"date": "12-23", "time": "14:20", "weekday": "周二", "slot": "下午", "proj": "工具箱",
                 "familyName": "签到插件", "summary": "切号401预检修复", "topic": "切号401预检修复",
                 "ruleTopic": "切号修复", "kind": "fork", "forkSeq": 2, "done": True, "result": "",
                 "title": "切号401预检修复"}},
        {"old": "美团每日自动领券",
         "ctx": {"date": "12-28", "time": "08:00", "weekday": "周一", "slot": "上午", "proj": "自动任务",
                 "familyName": "美团领券", "summary": "美团定时领券", "topic": "美团定时领券",
                 "ruleTopic": "美团领券", "kind": "auto", "forkSeq": 1, "done": True, "result": "今日已领过",
                 "title": "美团每日自动领券"}},
    ]
    samples = []
    for d in demo:
        dctx = dict(d["ctx"])
        dctx["summary"] = _style_preview_summary(dctx.get("summary"), payload.get("style"))
        samples.append({"old": d["old"], "new": build_from_blocks(blocks, dctx, opts)})
    text = samples[0]["new"] if samples else ""
    return {"ok": True, "text": text, "length": len(text), "samples": samples}


# ---------------------------------------------------------------------------
# 动态模型目录
# ---------------------------------------------------------------------------
def _workbuddy_pids():
    """返回当前存活 WorkBuddy-app.exe 进程 PID 集合（Windows ctypes Toolhelp，其他平台空集）。"""
    pids = set()
    if os.name != "nt":
        return pids
    try:
        import ctypes
        from ctypes import wintypes

        class PROCESSENTRY32W(ctypes.Structure):
            _fields_ = [
                ("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD), ("th32ProcessID", wintypes.DWORD),
                ("th32DefaultHeapID", ctypes.c_size_t), ("th32ModuleID", wintypes.DWORD), ("cntThreads", wintypes.DWORD),
                ("th32ParentProcessID", wintypes.DWORD), ("pcPriClassBase", ctypes.c_long), ("dwFlags", wintypes.DWORD),
                ("szExeFile", wintypes.WCHAR * 260),
            ]
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.CreateToolhelp32Snapshot.restype = ctypes.c_void_p
        k32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
        k32.Process32FirstW.argtypes = [ctypes.c_void_p, ctypes.POINTER(PROCESSENTRY32W)]
        k32.Process32NextW.argtypes = [ctypes.c_void_p, ctypes.POINTER(PROCESSENTRY32W)]
        k32.CloseHandle.argtypes = [ctypes.c_void_p]
        snap = k32.CreateToolhelp32Snapshot(0x00000002, 0)
        if not snap or snap == ctypes.c_void_p(-1).value:
            return pids
        try:
            pe = PROCESSENTRY32W()
            pe.dwSize = ctypes.sizeof(PROCESSENTRY32W)
            ok = k32.Process32FirstW(snap, ctypes.byref(pe))
            while ok:
                if str(pe.szExeFile or "").lower() == "workbuddy-app.exe":
                    pids.add(int(pe.th32ProcessID))
                ok = k32.Process32NextW(snap, ctypes.byref(pe))
        finally:
            k32.CloseHandle(snap)
    except Exception:  # noqa: BLE001
        return set()
    return pids


def _parse_credits(s, default=0.29):
    """解析倍率：兼容官方 'x0.06 credits'、'0.06x'、'0.06'、数值及 '免费/free' 等写法。"""
    if isinstance(s, (int, float)) and not isinstance(s, bool):
        try:
            return float(s)
        except Exception:  # noqa: BLE001
            return default
    try:
        t = str(s or "").strip().lower()
        if not t:
            return default
        if "free" in t or "免费" in t:
            return 0.0
        m = re.search(r"(\d+(?:\.\d+)?)", t)
        if m:
            return float(m.group(1))
        return default
    except Exception:  # noqa: BLE001
        return default


def _parse_time_ms(v, end_of_day=False):
    if v is None or v == "":
        return None
    if isinstance(v, (int, float)):
        f = float(v)
        if f > 1e11:
            return int(f)
        if f > 1e9:
            return int(f * 1000)
        return None
    s = str(v).strip()
    if re.match(r"^\d+(\.\d+)?$", s):
        return _parse_time_ms(float(s))
    try:
        iso = s[:-1] + "+00:00" if s.endswith("Z") else s
        dt = _dt.datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=_TZ8)
        return int(dt.timestamp() * 1000)
    except Exception:  # noqa: BLE001
        pass
    m = re.match(r"^(\d{4})-(\d{1,2})-(\d{1,2})", s)
    if m:
        y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
        hh, mm, ss = (23, 59, 59) if end_of_day else (0, 0, 0)
        try:
            return int(_dt.datetime(y, mo, d, hh, mm, ss, tzinfo=_TZ8).timestamp() * 1000)
        except Exception:  # noqa: BLE001
            return None
    return None


_START_KEYS = ("startTime", "startAt", "start_at", "beginTime", "validFrom", "valid_from", "startDate", "start_date")
_END_KEYS = ("endTime", "endAt", "end_time", "expireTime", "endDate", "end_date", "validUntil", "valid_until", "end")


def _promo_bounds(p):
    """返回 (start_ms, end_ms, display_end_ms, is_daily_only)。"""
    schedule = p.get("schedule") if isinstance(p.get("schedule"), dict) else {}
    start_ms = None
    end_ms = None
    disp_end_ms = None
    end_is_midnight_exclusive = False
    for src in (p, schedule):
        if start_ms is None:
            for k in _START_KEYS:
                if k in src:
                    start_ms = _parse_time_ms(src[k], end_of_day=False)
                    if start_ms:
                        break
        if end_ms is None:
            for k in _END_KEYS:
                if k in src:
                    raw = src[k]
                    end_ms = _parse_time_ms(raw, end_of_day=False)
                    if end_ms and k in ("validUntil", "valid_until") and isinstance(raw, str) and "T00:00:00" in raw:
                        end_is_midnight_exclusive = True
                    if end_ms:
                        disp_end_ms = end_ms
                        break

    # matchers.date_range 精确起止（真实活动格式 {date_range:{start:"2026-12-01", end:"2027-01-31"}}）
    range_end_ms = None
    range_start_ms = None
    matchers = p.get("matchers")
    if isinstance(matchers, list):
        for m in matchers:
            if isinstance(m, dict) and isinstance(m.get("date_range"), dict):
                dr = m["date_range"]
                if range_start_ms is None and dr.get("start"):
                    range_start_ms = _parse_time_ms(dr.get("start"), end_of_day=False)
                if range_end_ms is None and dr.get("end"):
                    range_end_ms = _parse_time_ms(dr.get("end"), end_of_day=True)
    if start_ms is None and range_start_ms:
        start_ms = range_start_ms
    if range_end_ms:
        disp_end_ms = range_end_ms
        if end_ms is None:
            end_ms = range_end_ms + 1000

    if end_is_midnight_exclusive and disp_end_ms and not range_end_ms:
        disp_end_ms = disp_end_ms - 86400000

    # 兜底扫描其他时间字段（排除图标、文案字段）
    if start_ms is None or end_ms is None:
        for k, v in p.items():
            if k in ("badge", "hover", "icon", "textZh", "description", "discount", "matchers"):
                continue
            ts = None
            if isinstance(v, (int, float)) and v > 1e9:
                ts = _parse_time_ms(v)
            elif isinstance(v, str) and re.search(r"\d{4}-\d{2}-\d{2}", v):
                ts = _parse_time_ms(v, end_of_day=False)
            if not ts:
                continue
            if start_ms is None and ts <= _now_ms():
                start_ms = ts
            elif end_ms is None and ts > _now_ms():
                end_ms = ts

    daily = schedule.get("daily") if isinstance(schedule.get("daily"), list) else None
    is_daily_only = bool(daily) and start_ms is None and end_ms is None and not range_end_ms
    return start_ms, end_ms, disp_end_ms, is_daily_only, daily


def _daily_window_active(daily):
    now = _dt.datetime.now(_TZ8)
    cur = now.hour * 60 + now.minute
    for win in daily:
        if not isinstance(win, dict):
            continue
        try:
            sh, sm = str(win.get("start") or "0:00").split(":")[:2]
            eh, em = str(win.get("end") or "23:59").split(":")[:2]
            s = int(sh) * 60 + int(sm)
            e = int(eh) * 60 + int(em)
            if s <= e:
                if s <= cur <= e:
                    return True
            else:
                if cur >= s or cur <= e:
                    return True
        except Exception:  # noqa: BLE001
            continue
    return False


def _active_promo_for_model(promos, model_id):
    now_ms = _now_ms()
    best = None
    best_prio = -1
    for p in promos:
        if not isinstance(p, dict):
            continue
        if p.get("enabled") is False or str(p.get("status") or "").lower() in ("disabled", "inactive", "ended", "expired"):
            continue
        m_ids = p.get("modelIds") or p.get("model_ids") or p.get("models") or []
        if isinstance(m_ids, str):
            m_ids = [m_ids]
        if model_id not in m_ids:
            continue
        disc = p.get("discount") if isinstance(p.get("discount"), dict) else None
        dc_raw = None
        if disc:
            dc_raw = disc.get("discountedCredits", disc.get("discounted_credits"))
        if dc_raw is None:
            dc_raw = p.get("discountedCredits", p.get("discounted_credits"))
        factor = None
        if disc and disc.get("factor") is not None:
            try:
                factor = float(disc.get("factor"))
            except Exception:  # noqa: BLE001
                factor = None
        if dc_raw is None and factor is None:
            # 纯角标活动不改价（如全天 0:00-23:59 的提示角标）
            continue
        start_ms, end_ms, disp_end_ms, is_daily_only, daily = _promo_bounds(p)
        active = True
        if start_ms is not None and now_ms < start_ms:
            active = False
        if end_ms is not None and now_ms > end_ms:
            active = False
        if active and is_daily_only and daily:
            active = _daily_window_active(daily)
        if not active:
            continue
        prio = 100
        try:
            prio = int(p.get("priority") or 100)
        except Exception:  # noqa: BLE001
            prio = 100
        free_disc = False
        disc_rate = None
        if dc_raw is not None:
            disc_rate = _parse_credits(dc_raw, default=-1)
            free_disc = (disc_rate == 0)
        if free_disc is False and factor == 0:
            free_disc = True
        if free_disc and disc_rate is None:
            disc_rate = 0.0
        score = prio + (10000 if free_disc else 0)
        if score > best_prio:
            best_prio = score
            best = (p, disc_rate, factor, disp_end_ms)
    return best


def _pick_cache_file():
    pattern = os.path.join(workbuddy_root(), "cache", "acc-product-config-v3-*.json")
    files = [f for f in glob.glob(pattern) if os.path.isfile(f)]
    if not files:
        return None, "none"
    mtimes = {f: os.path.getmtime(f) for f in files}
    alive = _workbuddy_pids()
    if alive:
        live = []
        for f in files:
            m = re.search(r"acc-product-config-v3-(\d+)-", os.path.basename(f))
            if m and int(m.group(1)) in alive:
                live.append(f)
        if live:
            chosen = max(live, key=lambda f: mtimes[f])
            return chosen, "cache_pid"
    chosen = max(files, key=lambda f: mtimes[f])
    return chosen, "cache_latest"


@_safe
def _merge_models_by_id(base_list, extra_list):
    merged = {}
    order = []
    for src in (base_list or []), (extra_list or []):
        if not isinstance(src, list):
            continue
        for m in src:
            if not isinstance(m, dict) or not m.get("id"):
                continue
            mid = str(m["id"])
            tags = m.get("tags") if isinstance(m.get("tags"), list) else []
            if "text-to-image" in [str(x) for x in tags]:
                continue
            if mid not in merged:
                merged[mid] = dict(m)
                order.append(mid)
            else:
                upd = dict(merged[mid])
                for k, v in m.items():
                    if v is not None:
                        upd[k] = v
                merged[mid] = upd
    return [merged[mid] for mid in order]


def list_models(force=False):
    cache_key = workbuddy_root()
    if not force and cache_key in _MODEL_CACHE:
        ts, payload = _MODEL_CACHE[cache_key]
        if time.time() - ts < _MODEL_CACHE_TTL:
            return copy.deepcopy(payload)

    path, source = _pick_cache_file()
    data = {}
    if path:
        try:
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if not isinstance(data, dict):
                data = {}
        except Exception:  # noqa: BLE001
            data = {}

    # 1) 合并官方云端产品目录 /v3/config（仅桌面登录时发只读 GET，离线自动用 last-good 缓存；不碰 RT）
    catalog_source = "local_static"
    catalog_stale = False
    remote_models = None
    remote_promos = None
    remote_cli_models = None
    try:
        rc = _hook("fetch_model_catalog", None, force=bool(force))
        if isinstance(rc, dict) and isinstance(rc.get("models"), list) and rc.get("models"):
            remote_models = rc.get("models")
            if isinstance(rc.get("model_promotions"), list):
                remote_promos = rc.get("model_promotions")
            if isinstance(rc.get("cli_models"), list) and rc.get("cli_models"):
                remote_cli_models = rc.get("cli_models")
            catalog_source = str(rc.get("source") or "v3_config")
            catalog_stale = bool(rc.get("stale"))
    except Exception:  # noqa: BLE001
        pass

    cli_models = set()
    agents = data.get("agents")
    if isinstance(agents, list):
        for a in agents:
            if isinstance(a, dict) and a.get("name") == "cli" and isinstance(a.get("models"), list):
                cli_models = {str(x) for x in a["models"]}
                break
    if remote_cli_models:
        cli_models = {str(x) for x in remote_cli_models}

    promos_raw = remote_promos if remote_promos is not None else (
        data.get("modelPromotions") if isinstance(data.get("modelPromotions"), list) else [])
    compact_promos = []
    for p in promos_raw:
        if not isinstance(p, dict):
            continue
        badge = p.get("badge")
        badge_text = ""
        if isinstance(badge, dict):
            badge_text = badge.get("text") or badge.get("label") or badge.get("shortLabel") or ""
            if "data:image" in str(badge_text):
                badge_text = ""
        elif isinstance(badge, str) and "data:image" not in badge:
            badge_text = badge
        _s, _e, disp_end, _ido, _d = _promo_bounds(p)
        start_ms, end_ms = _s, _e
        s_txt = _dt8(start_ms).strftime("%Y-%m-%d %H:%M") if start_ms and _dt8(start_ms) else ""
        e_txt = _dt8(disp_end or end_ms).strftime("%Y-%m-%d") if (disp_end or end_ms) and _dt8(disp_end or end_ms) else ""
        compact_promos.append({
            "id": str(p.get("id") or ""),
            "badge_text": str(badge_text),
            "start": s_txt,
            "end": e_txt,
            "model_ids": [str(x) for x in (p.get("modelIds") or p.get("model_ids") or [])],
        })

    # 2) 本地静态 + 云端目录合并后，补入已知免费/常用兜底模型（如 hy4.1-flash 不在静态文件里）
    raw_models = _merge_models_by_id(data.get("models") or [], remote_models or [])
    # 兜底模型仅补缺（不覆盖静态/云端目录里已有的真实倍率，如 glm-5.3-flash 静态 0.06x 不被旧兜底 0.08x 覆盖）
    existing_ids = {str(m.get("id")) for m in raw_models if isinstance(m, dict) and m.get("id")}
    fallback_add = []
    for fb in _FALLBACK_MODELS:
        if fb["id"] in existing_ids:
            continue
        r = float(fb.get("rate") or 0.0)
        fallback_add.append({
            "id": fb["id"], "name": fb.get("name") or fb["id"],
            "credits": "x%.2f credits" % r, "free": bool(r == 0.0 or fb.get("free")),
        })
    raw_models = _merge_models_by_id(raw_models, fallback_add)

    out_models = []
    for m in raw_models:
        if not isinstance(m, dict) or not m.get("id"):
            continue
        mid = str(m["id"])
        mname = str(m.get("name") or m.get("label") or mid)
        base_rate = _parse_credits(m.get("credits"), default=0.29)
        promo_info = _active_promo_for_model(promos_raw, mid)
        rate = base_rate
        active_promo = None
        disp_end = None
        badge_label = ""
        if promo_info:
            p, disc_rate, factor, disp_end = promo_info
            if disc_rate is not None and disc_rate >= 0:
                rate = disc_rate
            elif factor is not None:
                rate = round(base_rate * factor, 4)
            active_promo = p
            badge = p.get("badge")
            if isinstance(badge, dict):
                badge_label = badge.get("text") or badge.get("label") or ""
        rate = round(float(rate), 4)
        if m.get("free") is True or abs(rate) < 1e-9:
            rate = 0.0
        free = (rate == 0.0)
        rate_text = "%.2fx" % rate
        if active_promo is not None and free:
            tag = badge_label or "限时免费"
        elif rate <= 0.10:
            tag = "低价"
        elif rate > 0.25:
            tag = "较高"
        else:
            tag = "常规"
        if active_promo is not None:
            if disp_end and _dt8(disp_end):
                mmdd = _dt8(disp_end).strftime("%m-%d")
                until = ("限免至 %s · 每日免费额度" % mmdd) if free else ("优惠至 %s" % mmdd)
            else:
                until = "限时免费（以客户端显示为准）" if free else "限时优惠（以客户端显示为准）"
        else:
            until = "按倍率消耗积分"
        out_models.append({
            "id": mid, "name": mname, "rate": rate, "rate_text": rate_text,
            "credits": str(m.get("credits") or ""), "free": free, "tag": tag, "until": until,
            "cli_allowed": (mid in cli_models) if cli_models else True,
        })
    # CLI 可用模型排前面，其余按倍率排序（cli_allowed 仅作展示排序提示，不做过滤）
    out_models.sort(key=lambda x: (not x["cli_allowed"], x["rate"], x["id"]))
    payload = {
        "ok": True, "read_at": _iso_now(), "source": source,
        "catalog_source": catalog_source, "catalog_stale": catalog_stale,
        "models": out_models, "promotions": compact_promos,
    }
    _MODEL_CACHE[cache_key] = (time.time(), copy.deepcopy(payload))
    return payload


_FALLBACK_MODELS = [
    {"id": "hy4.1-flash", "name": "Hy4.1 flash", "rate": 0.0, "rate_text": "0.00x", "free": True, "cli_allowed": True},
    {"id": "glm-5.3-flash", "name": "GLM-5.3-Flash", "rate": 0.08, "rate_text": "0.08x", "free": False, "cli_allowed": True},
    {"id": "minimax-m3.1-flash", "name": "MiniMax-M3.1-Flash", "rate": 0.08, "rate_text": "0.08x", "free": False, "cli_allowed": True},
]


def effective_models(policy, models_list=None):
    try:
        policy = _normalize_policy(policy) if isinstance(policy, dict) else _normalize_policy({})
        notes = []
        if policy.get("rule_only"):
            return {"rule_only": True, "chain": [], "notes": ["纯规则模式：不调用模型，直接按模板拼标题"]}

        models = None
        if isinstance(models_list, dict):
            models = models_list.get("models")
        elif isinstance(models_list, list):
            models = models_list
        if models is None:
            try:
                lm = list_models()
                models = lm.get("models") if isinstance(lm, dict) else None
            except Exception:  # noqa: BLE001
                models = None
        if not models:
            models = _FALLBACK_MODELS
            notes.append("未读到模型缓存，先按常用模型兜底排列")

        # Web 归纳已改为纯 HTTP 直连 /v2/chat/completions，不受 CLI 模型白名单限制：
        # 不再按 cli_allowed 排除模型；cli_allowed 仅作为同倍率下的排序次要提示。
        pool = [m for m in models if m.get("id")]
        notes.append("Web 直连归纳不再按 CLI 白名单排除模型")
        cost_cap = policy.get("cost_cap") or "free"

        def cap_ok(m):
            r = float(m.get("rate") or 0.0)
            if cost_cap == "free":
                return r == 0.0 or bool(m.get("free"))
            if cost_cap == "0.10":
                return r <= 0.10 + 1e-9
            if cost_cap == "0.15":
                return r <= 0.15 + 1e-9
            return True

        by_id = {str(m["id"]): m for m in pool}
        selected_ids = [str(x) for x in (policy.get("model_ids") or [])]
        chain = []
        used = set()

        def add_model(m, auto_sub):
            mid = str(m["id"])
            if mid in used:
                return
            used.add(mid)
            rate = round(float(m.get("rate") or 0.0), 4)
            chain.append({
                "id": mid,
                "name": str(m.get("name") or mid),
                "rate": rate,
                "rate_text": m.get("rate_text") or ("%.2fx" % rate),
                "auto_sub": bool(auto_sub),
            })

        for mid in selected_ids:
            m = by_id.get(mid)
            if m is None:
                notes.append("勾选的模型「%s」当前不在客户端可用列表里" % mid)
                continue
            if not cap_ok(m):
                notes.append("勾选的模型「%s」超出当前费用上限，已跳过" % (m.get("name") or mid))
                continue
            add_model(m, False)

        if policy.get("fallback") == "auto":
            for m in sorted(pool, key=lambda x: (float(x.get("rate") or 0.0), 0 if x.get("cli_allowed", True) else 1)):
                if cap_ok(m):
                    add_model(m, True)
        else:
            notes.append("未开启自动补模型：只使用勾选列表里的模型")

        if not chain and cost_cap == "free" and policy.get("fallback") == "auto":
            add_model({"id": "hy4.1-flash", "name": "Hy4.1 flash", "rate": 0.0, "rate_text": "0.00x"}, True)
            notes.append("免费模型目录暂空，已用已知免费模型 hy4.1-flash（0.00x）兜底")
        if not chain:
            notes.append("当前费用上限内没有可用模型，建议放宽倍率上限或勾选便宜备选模型")
        return {"rule_only": False, "chain": chain, "notes": notes}
    except Exception as e:  # noqa: BLE001
        return {"rule_only": False, "chain": [], "notes": ["模型链计算失败：%s" % str(e)]}


# ---------------------------------------------------------------------------
# 只读数据库、血缘匹配与转录抽样
# ---------------------------------------------------------------------------
SESSION_BASE_COLS = [
    "id", "user_id", "title", "custom_title", "status", "created_at", "updated_at", "last_activity_at",
    "deleted_at", "transport", "conversation_origin", "cwd", "space_id", "group_id", "group_title",
    "session_settings", "is_background_automation", "mode",
]


def _table_cols(con, table):
    try:
        return [r[1] for r in con.execute("PRAGMA table_info(%s)" % table).fetchall()]
    except Exception:  # noqa: BLE001
        return []


def _table_exists(con, table):
    try:
        r = con.execute("SELECT name FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone()
        return bool(r)
    except Exception:  # noqa: BLE001
        return False


def _row_session_meta(raw):
    """把 DB 一行 dict 规范化成内部行结构。"""
    sid = str(raw.get("id") or "")
    tags = {}
    for col in ("session_settings", "tags"):
        v = raw.get(col)
        if isinstance(v, str) and v.strip():
            try:
                v = json.loads(v)
            except Exception:  # noqa: BLE001
                v = None
        if isinstance(v, dict):
            if isinstance(v.get("conversationTags"), dict):
                for k, val in v["conversationTags"].items():
                    tags.setdefault(k, val)
            for k in ("fork.sourceId", "fork.sourceTitle", "fork.boundaryRequestId"):
                if v.get(k):
                    tags.setdefault(k, v[k])
    fork_sid = tags.get("fork.sourceId") or raw.get("fork_source_id") or ""
    fork_src_title = tags.get("fork.sourceTitle") or ""
    boundary = tags.get("fork.boundaryRequestId") or tags.get("fork.boundary_request_id") or ""

    origin = raw.get("conversation_origin")
    if origin is None:
        origin = raw.get("origin")
    transport = raw.get("transport") or "local"
    status = raw.get("status") or ""
    created_ms = _to_ms(raw.get("created_at")) or 0
    title = raw.get("title") or ""
    custom_title = raw.get("custom_title")
    display_title = custom_title or title or "(无标题)"
    is_auto = bool(origin == "scheduler" or raw.get("is_background_automation") in (1, True, "1"))
    return {
        "sid": sid, "uid": str(raw.get("user_id") or ""), "title": title, "custom_title": custom_title,
        "display_title": display_title, "status": status, "created_ms": created_ms,
        "transport": transport, "origin": origin or "", "cwd": raw.get("cwd") or "",
        "space_id": raw.get("space_id") or "", "group_id": raw.get("group_id") or "",
        "group_title": raw.get("group_title") or "", "fork_sid": str(fork_sid) if fork_sid else "",
        "fork_src_title": fork_src_title or "", "boundary": boundary or "",
        "is_auto": is_auto,
    }


def _query_sessions(where_sql, params, include_cols=None):
    path = db_file()
    if not os.path.exists(path):
        return []
    con = _connect_ro(path)
    try:
        tbl_cols = _table_cols(con, "sessions")
        cols = [c for c in SESSION_BASE_COLS if c in tbl_cols]
        if "origin" in tbl_cols and "origin" not in cols:
            cols.append("origin")
        if "tags" in tbl_cols and "tags" not in cols:
            cols.append("tags")
        if include_cols:
            for c in include_cols:
                if c in tbl_cols and c not in cols:
                    cols.append(c)
        sql = "SELECT %s FROM sessions" % ", ".join(cols)
        if where_sql:
            sql += " WHERE " + where_sql
        cur = con.execute(sql, tuple(params or ()))
        return [_row_session_meta(dict(zip(cols, r))) for r in cur.fetchall()]
    finally:
        con.close()


def _query_one_session(sid):
    rows = _query_sessions("id=?", [sid])
    return rows[0] if rows else None


def _spaces_map():
    path = db_file()
    if not os.path.exists(path):
        return {}
    con = _connect_ro(path)
    try:
        if not _table_exists(con, "spaces"):
            return {}
        return {str(r[0]): str(r[1] or "") for r in con.execute("SELECT id, name FROM spaces").fetchall()}
    except Exception:  # noqa: BLE001
        return {}
    finally:
        con.close()


def _is_manual_row(m):
    ct = (m.get("custom_title") or "").strip()
    if not ct:
        return False
    if FORK_DEFAULT_RE.match(ct):
        return False
    if m.get("is_auto") and ct == (m.get("title") or "").strip():
        return False
    return True


def _short_project(cwd, space_name):
    c = (cwd or "").replace("\\", "/").rstrip("/")
    base = c.split("/")[-1] if c else ""
    if not base:
        base = space_name or "项目"
    if base.lower() == "workbuddy-toolbox":
        return "工具箱"
    return base[:12] or "项目"


_RE_SYSREM = re.compile(r"<system-reminder\b[^>]*>.*?</system-reminder>", re.DOTALL)
_RE_SYSREM_TAG = re.compile(r"</?system-reminder[^>]*>")
_RE_LOCAL_CMD = re.compile(r"<local-command-(?:stdout|stderr)\b[^>]*>.*?</local-command-(?:stdout|stderr)>", re.DOTALL)
_RE_META_BLOCK = re.compile(
    r"<(?:user_info|identity_context|project_context|memory_system|memory|connector-status|craft_mode|working_modes|agent_loop)\b[^>]*>.*?</(?:user_info|identity_context|project_context|memory_system|memory|connector-status|craft_mode|working_modes|agent_loop)>",
    re.DOTALL,
)
_RE_NOISE_TAG = re.compile(r"</?(?:user_query|system|command-name|command-message|command-args|ide_selection|ide_opened_file)\b[^>]*>")
_RE_WS = re.compile(r"\s+")

_RE_ATTACH = re.compile(r"@image#[^\s]+|@[^\s，。]+\.(?:png|jpg|jpeg|webp|gif)", re.IGNORECASE)
_RE_COMMENT_VAL = re.compile(r'"comment"\s*:\s*"([^"\n]{1,120})"')
_RE_SYS_ONLY_PREFIX = re.compile(r"^\s*<(?:teammate-message|task-notification|conversation_history_summary|system-reminder|subagent|local-command)", re.I)

# 只读性能缓存：键均含文件 size/mtime，文件变化自动失效；绝不影响 0 写入语义
_JSONL_PATH_CACHE = {}
_SAMPLE_CACHE = {}


def _extract_uq_inner(text):
    """在完整文本中用 C 级字符串查找提取 <user_query>...</user_query> 内文。"""
    if not text or "<user_query>" not in text:
        return ""
    out = []
    pos = 0
    while True:
        a = text.find("<user_query>", pos)
        if a < 0:
            break
        b = text.find("</user_query>", a + 12)
        if b < 0:
            out.append(text[a + 12:a + 700])
            break
        out.append(text[a + 12:b])
        pos = b + 13
    return " ".join(x for x in out if x.strip())


def _clean_plain_text(s):
    s = _RE_SYSREM.sub(" ", s)
    s = _RE_SYSREM_TAG.sub(" ", s)
    s = _RE_LOCAL_CMD.sub(" ", s)
    s = _RE_META_BLOCK.sub(" ", s)
    s = _RE_NOISE_TAG.sub(" ", s)
    s = _RE_ATTACH.sub(" ", s)
    return _RE_WS.sub(" ", s).strip()[:380]


def _extract_msg_text(obj):
    role = str(obj.get("role") or "")
    content = obj.get("content")
    parts = []
    if isinstance(content, str):
        parts.append(content[:65536])
    elif isinstance(content, list):
        for item in content[:16]:
            if isinstance(item, dict):
                txt = item.get("text")
                if isinstance(txt, str) and item.get("type") in (None, "text", "input_text", "output_text"):
                    parts.append(txt[:65536])
    if not parts:
        return ""
    if role == "user":
        uq_parts = []
        for p in parts:
            inner = _extract_uq_inner(p)
            if inner:
                uq_parts.append(inner[:900])
        if uq_parts:
            joined_uq = " ".join(uq_parts)
            if "wb-browser-comments" in joined_uq:
                cmts = _RE_COMMENT_VAL.findall(joined_uq)
                if cmts:
                    return _clean_plain_text("；".join(cmts[:4]))
            s = _RE_NOISE_TAG.sub(" ", joined_uq)
            s = _RE_ATTACH.sub(" ", s)
            return _RE_WS.sub(" ", s).strip()[:380]
        s = _clean_plain_text(" ".join(parts)[:12000])
        return s
    s = _clean_plain_text(" ".join(parts)[:2400])
    return s


_JSONL_INDEX_CACHE = {"ts": 0.0, "root": "", "map": {}}


def _find_jsonl(sid):
    now = time.time()
    root = projects_dir()
    idx = _JSONL_INDEX_CACHE
    if idx["root"] != root or now - idx["ts"] >= 60.0 or not idx["map"]:
        fmap = {}
        try:
            for dirpath, _dirnames, filenames in os.walk(root):
                for fn in filenames:
                    if fn.endswith(".jsonl"):
                        stem = fn[:-6]
                        full = os.path.join(dirpath, fn)
                        if stem not in fmap:
                            fmap[stem] = full
        except Exception:  # noqa: BLE001
            pass
        idx["map"] = fmap
        idx["root"] = root
        idx["ts"] = now
    found = idx["map"].get(sid)
    if found and os.path.isfile(found):
        return found
    # 目录索引未命中时兜底一次直接 glob（兼容子目录命名变化/刚落盘文件）
    try:
        files = [f for f in glob.glob(os.path.join(root, "*", sid + ".jsonl")) if os.path.isfile(f)]
        if files:
            files.sort(key=lambda f: os.path.getmtime(f), reverse=True)
            idx["map"][sid] = files[0]
            return files[0]
    except Exception:  # noqa: BLE001
        pass
    return None


def _bytes_msg_lines(buf, drop_head=False, drop_tail=False):
    """从字节切片中挑出用户/助手 message 行，过滤 >128KB 的巨型行；返回 [(bline, is_user)]。"""
    if not buf:
        return []
    if drop_head and b"\n" in buf:
        buf = buf.split(b"\n", 1)[1]
    if drop_tail and b"\n" in buf:
        buf = buf.rsplit(b"\n", 1)[0]
    out = []
    for ln in buf.split(b"\n"):
        if not ln or len(ln) > 131072 or b'"message"' not in ln:
            continue
        if b'"role":"user"' in ln or b'"role": "user"' in ln:
            out.append((ln, True))
        elif b'"role":"assistant"' in ln or b'"role": "assistant"' in ln:
            out.append((ln, False))
    return out


def _parse_byte_items(items):
    out = []
    for idx, pair in enumerate(items):
        ln, is_u = pair
        try:
            o = json.loads(ln.decode("utf-8", "replace"))
        except Exception:  # noqa: BLE001
            continue
        if not isinstance(o, dict):
            continue
        role = o.get("role") if o.get("role") in ("user", "assistant") else ("user" if is_u else "assistant")
        txt = _extract_msg_text(o)
        if txt:
            out.append((idx, role, txt))
    return out


def _human_first_user(items):
    """从候选用户消息中挑出真实人类提问：优先含 <user_query> 的，排除子代理汇报/历史摘要等纯系统注入。"""
    items = items[:25]
    for ln, is_u in items:
        if not is_u or b"<user_query>" not in ln:
            continue
        for _i, role, txt in _parse_byte_items([(ln, True)]):
            if txt and "<" not in txt[:2]:
                return txt
    for ln, is_u in items:
        if not is_u or _RE_SYS_ONLY_PREFIX.search(ln[:120].decode("utf-8", "replace")):
            continue
        if b"wb-browser-comments" in ln[:200]:
            cmts = _RE_COMMENT_VAL.findall(ln.decode("utf-8", "replace"))
            if cmts:
                return _clean_plain_text("；".join(cmts[:4]))
        for _i, role, txt in _parse_byte_items([(ln, True)]):
            if txt and txt[0] not in "<{" and "Summary of the conversation" not in txt:
                return txt
    return ""


def _sample_session(m):
    """只读增量抽样，绝不写 JSONL 任何字节；二进制分块定位锚点，最多读首尾/分叉后片段。"""
    if m.get("transport") != "local":
        return {
            "sample_text": "", "note": ("每天定时自动跑的同名任务" if m.get("is_auto") else "云端对话没有本地正文，按原标题概括"),
            "has_transcript": False, "empty_fork": False, "anchor_found": False, "first_user": "",
        }
    path = _find_jsonl(m["sid"])
    if not path:
        return {
            "sample_text": "", "note": ("每天定时自动跑的同名任务" if m.get("is_auto") else "没读到本地聊天记录，按标题概括"),
            "has_transcript": False, "empty_fork": False, "anchor_found": False, "first_user": "",
        }

    boundary = m.get("boundary") or ""
    try:
        st = os.stat(path)
        cache_key = (os.path.normcase(path), int(st.st_size), int(st.st_mtime_ns), boundary, bool(m.get("fork_sid")))
        fsize = int(st.st_size)
    except OSError:
        cache_key = None
        fsize = 0
    if cache_key is not None and cache_key in _SAMPLE_CACHE:
        return copy.deepcopy(_SAMPLE_CACHE[cache_key])

    def pack(selected):
        seen = set()
        ordered = []
        for item in sorted(selected, key=lambda x: x[0]):
            if item[0] not in seen:
                seen.add(item[0])
                ordered.append(item)
        joined = "\n".join(("用户：" if r == "user" else "助手：") + t for _i, r, t in ordered)
        return joined[:1600]

    def first_user_from(head_items):
        return _human_first_user(head_items)

    res = None
    try:
        with open(path, "rb") as f:
            size = fsize or os.fstat(f.fileno()).st_size
            head_b = f.read(min(size, 262144)) if size else b""
            head_items = _bytes_msg_lines(head_b, drop_tail=(size > 262144))
            first_user = first_user_from(head_items)

            found_abs = -1
            if m.get("fork_sid") and boundary:
                needle = boundary.encode("utf-8")
                cursor = size
                searched = 0
                max_lookback = 32 * 1024 * 1024  # 最多回看 32MB，避免在超大 JSONL 上无限反向扫描
                while cursor > 0 and found_abs < 0 and searched < max_lookback:
                    step = min(4194304, max_lookback - searched)
                    read_start = max(0, cursor - step)
                    f.seek(read_start)
                    buf = f.read(cursor - read_start)
                    i = buf.rfind(needle)
                    if i >= 0:
                        found_abs = read_start + i
                        break
                    searched += (cursor - read_start)
                    if read_start == 0:
                        break
                    cursor = read_start + len(needle)

            if m.get("fork_sid") and found_abs >= 0:
                f.seek(found_abs)
                f.readline(8 * 1024 * 1024)  # 跳过 anchor 所在整行
                post_start = f.tell()
                f.seek(post_start)
                post_cap = 2 * 1024 * 1024  # 最多读锚点后 2MB
                post_end_est = post_start + post_cap
                post_b = f.read(post_cap)
                post_lines = _bytes_msg_lines(post_b, drop_head=False, drop_tail=(size > post_end_est))
                # 若 2MB 窗口未覆盖到文件尾，再补读文件末尾 384KB 窗口保证尾部样本不丢
                if size > post_end_est:
                    f.seek(max(post_start, size - 393216))
                    tail_b = f.read()
                    tail_lines = _bytes_msg_lines(tail_b, drop_head=True, drop_tail=True)
                    post_items = post_lines + tail_lines
                else:
                    post_items = post_lines
                inc_users_raw = [x for x in post_items if x[1]]
                if not inc_users_raw:
                    res = {
                        "sample_text": "", "note": "刚分出来还没聊", "has_transcript": True,
                        "empty_fork": True, "anchor_found": True, "first_user": first_user,
                    }
                else:
                    sel = inc_users_raw[:4] + post_items[-4:]
                    inc_msgs = _parse_byte_items(sel)
                    inc_users = [x for x in inc_msgs if x[1] == "user"]
                    inc_cnt = len(post_items)
                    if not inc_users:
                        res = {
                            "sample_text": "", "note": "刚分出来还没聊", "has_transcript": True,
                            "empty_fork": True, "anchor_found": True, "first_user": first_user,
                        }
                    else:
                        pick = list(inc_users[:2]) + list(inc_msgs[-3:])
                        fu_txt = _human_first_user(inc_users_raw)
                        res = {
                            "sample_text": pack(pick),
                            "note": "只看分开后聊的 %d 条内容" % max(inc_cnt, len(inc_users)),
                            "has_transcript": True, "empty_fork": False, "anchor_found": True,
                            "first_user": first_user, "fork_first_user": fu_txt,
                        }
            elif m.get("fork_sid"):
                f.seek(max(0, size - 393216))
                tail_items = _bytes_msg_lines(f.read(), drop_head=(size > 393216), drop_tail=True)
                tail_msgs = _parse_byte_items(tail_items[-10:])
                res = {
                    "sample_text": pack(tail_msgs), "note": "按对话尾部内容概括", "has_transcript": True,
                    "empty_fork": False, "anchor_found": False, "first_user": first_user,
                }
            else:
                tail_items = head_items
                if size > 262144:
                    f.seek(max(0, size - 393216))
                    tail_items = _bytes_msg_lines(f.read(), drop_head=True, drop_tail=True)
                hu = [x for x in head_items if x[1]][:2]
                ts = tail_items[-5:]
                sel = list(hu) + ts
                msgs = _parse_byte_items(sel)
                note = ("每天定时自动跑的同名任务" if m.get("is_auto") else "首问 + 最新进展")
                res = {
                    "sample_text": pack(msgs), "note": note, "has_transcript": True,
                    "empty_fork": False, "anchor_found": False, "first_user": first_user,
                }
    except Exception:  # noqa: BLE001
        res = {
            "sample_text": "", "note": "没读到本地聊天记录，按标题概括", "has_transcript": False,
            "empty_fork": False, "anchor_found": False, "first_user": "",
        }

    if cache_key is not None and res is not None:
        if len(_SAMPLE_CACHE) > 600:
            _SAMPLE_CACHE.clear()
        _SAMPLE_CACHE[cache_key] = copy.deepcopy(res)
    return res or {
        "sample_text": "", "note": "", "has_transcript": False,
        "empty_fork": False, "anchor_found": False, "first_user": "",
    }


def _read_lineage_ro():
    """打开 lineage.db 只读连接；不存在返回 None，绝不创建文件。"""
    path = lineage_db()
    if not os.path.exists(path):
        return None
    try:
        con = _connect_ro(path)
        return con
    except Exception:  # noqa: BLE001
        return None


def _query_wb_by_ids(sids):
    if not sids or not os.path.exists(db_file()):
        return {}
    out = {}
    con = _connect_ro(db_file())
    try:
        tbl_cols = _table_cols(con, "sessions")
        cols = [c for c in SESSION_BASE_COLS if c in tbl_cols]
        uniq = list(dict.fromkeys(str(s) for s in sids if s))
        for i in range(0, len(uniq), 400):
            chunk = uniq[i:i + 400]
            marks = ",".join("?" for _ in chunk)
            cur = con.execute("SELECT %s FROM sessions WHERE id IN (%s)" % (", ".join(cols), marks), chunk)
            for r in cur.fetchall():
                d = dict(zip(cols, r))
                out[str(d["id"])] = d
    except Exception:  # noqa: BLE001
        pass
    finally:
        con.close()
    return out


def _match_replicas_for_source(src_row, target_uid, ldb_con=None):
    """严格血缘匹配目标账号本地副本。

    返回 {"candidates": [wb_row_dict...], "ambiguous": bool}。
    只认精确副本关系（instance.cloned_from_sid 或未撤销的 type='copy' 血缘事件），绝不按 logical_id 或标题瞎配对。
    """
    src_sid = str(src_row.get("sid") or "") if isinstance(src_row, dict) else ""
    target_uid = str(target_uid)
    out = _match_replicas_for_sources_batch([src_row], [target_uid], ldb_con=ldb_con)
    return out.get((src_sid, target_uid), {"candidates": [], "ambiguous": False})


def _match_replicas_for_sources_batch(src_rows, target_uids, ldb_con=None):
    """批量版严格血缘副本匹配：一次预取所有源会话与目标账号的血缘与副本行，避免逐条查库。

    返回 {(src_sid, target_uid): {"candidates": [wb_row_dict...], "ambiguous": bool}}，
    每个键的取值规则与 _match_replicas_for_source 完全一致。
    """
    src_meta = {}
    for r in (src_rows or []):
        if not isinstance(r, dict):
            continue
        sid = str(r.get("sid") or r.get("id") or "")
        if sid:
            src_meta[sid] = str(r.get("uid") or "")
    src_sids = list(src_meta.keys())
    target_uids = [str(u) for u in (target_uids or []) if str(u or "").strip()]
    target_uids = list(dict.fromkeys(target_uids))

    results = {(s, tu): {"candidates": [], "ambiguous": False}
               for s in src_sids for tu in target_uids}
    if not src_sids or not target_uids:
        return results

    own_con = False
    if ldb_con is None:
        ldb_con = _read_lineage_ro()
        own_con = ldb_con is not None

    try:
        exact_by_pair = {(s, tu): set() for s in src_sids for tu in target_uids}
        cloned_by_src = {s: set() for s in src_sids}

        def _chunks(values, size=400):
            vals = list(values)
            for i in range(0, len(vals), size):
                yield vals[i:i + size]

        if ldb_con is not None:
            has_inst = _table_exists(ldb_con, "instance")
            has_event = _table_exists(ldb_con, "lineage_event")

            if has_inst:
                try:
                    for chunk in _chunks(src_sids):
                        marks = ",".join("?" for _ in chunk)
                        for r in ldb_con.execute(
                                "SELECT cloned_from_sid, sid FROM instance WHERE cloned_from_sid IN (%s)" % marks,
                                chunk).fetchall():
                            if not (r[0] and r[1]):
                                continue
                            src_s = str(r[0])
                            cand_sid = str(r[1])
                            if src_s in cloned_by_src and cand_sid != src_s:
                                cloned_by_src[src_s].add(cand_sid)
                except Exception:  # noqa: BLE001
                    pass

            if has_event:
                try:
                    copy_events = []
                    for chunk in _chunks(src_sids):
                        marks = ",".join("?" for _ in chunk)
                        for r in ldb_con.execute(
                                "SELECT id, src_sid, to_uid, dst_sid FROM lineage_event "
                                "WHERE type='copy' AND src_sid IN (%s) AND dst_sid IS NOT NULL" % marks,
                                chunk).fetchall():
                            if r[1] and r[3]:
                                copy_events.append((r[0] or 0, str(r[1]), "" if r[2] is None else str(r[2]), str(r[3])))
                    # 已被回滚撤销的 copy 事件（存在同 (src_sid, dst_sid) 且 id 更晚的 rollback 事件）排除
                    rb_max_id = {}
                    for chunk in _chunks(src_sids):
                        marks = ",".join("?" for _ in chunk)
                        for r in ldb_con.execute(
                                "SELECT MAX(id), src_sid, dst_sid FROM lineage_event "
                                "WHERE type='rollback' AND src_sid IN (%s) AND dst_sid IS NOT NULL "
                                "GROUP BY src_sid, dst_sid" % marks, chunk).fetchall():
                            if r[1] and r[2] and r[0] is not None:
                                rb_max_id[(str(r[1]), str(r[2]))] = int(r[0])
                    for eid, src_s, to_uid, cand_sid in copy_events:
                        if cand_sid == src_s or src_s not in cloned_by_src:
                            continue
                        if rb_max_id.get((src_s, cand_sid), -1) > eid:
                            continue
                        for tu in target_uids:
                            if to_uid == tu:
                                exact_by_pair[(src_s, tu)].add(cand_sid)
                except Exception:  # noqa: BLE001
                    pass

        # cloned_from_sid 直接指向源会话的克隆候选（实时归属由 verified 按 workbuddy.db user_id 复核）
        for src_s, cset in cloned_by_src.items():
            for cand_sid in cset:
                for tu in target_uids:
                    exact_by_pair[(src_s, tu)].add(cand_sid)

        all_cand_ids = set()
        for ids in exact_by_pair.values():
            all_cand_ids |= ids

        recycled_sids = set()
        if ldb_con is not None and all_cand_ids and _table_exists(ldb_con, "instance"):
            try:
                for chunk in _chunks(sorted(all_cand_ids)):
                    marks = ",".join("?" for _ in chunk)
                    for r in ldb_con.execute(
                            "SELECT sid FROM instance WHERE sid IN (%s) "
                            "AND recycled_at IS NOT NULL AND recycled_at != ''" % marks, chunk).fetchall():
                        if r[0]:
                            recycled_sids.add(str(r[0]))
            except Exception:  # noqa: BLE001
                pass

        # 全局只连一次 workbuddy.db 查询候选行
        wb_rows = _query_wb_by_ids(list(all_cand_ids))

        def verified(sid, target_uid, src_uid):
            r = wb_rows.get(sid)
            if not r:
                return None
            if sid in recycled_sids:
                return None
            if str(r.get("user_id") or "") != target_uid:
                return None
            if r.get("transport") not in ("local", None):
                return None
            if not _is_live_deleted_at(r.get("deleted_at")):
                return None
            # 防止目标本身又恰好等于源本
            if src_uid and str(r.get("user_id")) == src_uid and target_uid != src_uid:
                return None
            return r

        for s in src_sids:
            src_uid = src_meta[s]
            for tu in target_uids:
                exact_verified = []
                for cand_s in sorted(exact_by_pair[(s, tu)]):
                    vr = verified(cand_s, tu, src_uid)
                    if vr:
                        exact_verified.append(vr)
                if len(exact_verified) == 1:
                    results[(s, tu)] = {"candidates": exact_verified, "ambiguous": False}
                elif len(exact_verified) > 1:
                    results[(s, tu)] = {"candidates": [], "ambiguous": True}
        return results
    finally:
        if own_con and ldb_con is not None:
            try:
                ldb_con.close()
            except Exception:  # noqa: BLE001
                pass


# ---------------------------------------------------------------------------
# 跨账号同步状态
# ---------------------------------------------------------------------------
def _bound_accounts():
    items = []
    reg = _hook("load_registry") or {}
    if isinstance(reg, dict) and isinstance(reg.get("accounts"), list):
        for a in reg["accounts"]:
            if isinstance(a, dict) and a.get("uid"):
                label = a.get("nickname") or a.get("name") or a.get("label") or ("账号 " + str(a["uid"])[:6])
                items.append({"uid": str(a["uid"]), "label": str(label)})
    if not items:
        disc = _hook("discover_accounts")
        if isinstance(disc, list):
            for a in disc:
                if isinstance(a, dict) and a.get("uid"):
                    label = a.get("nickname") or a.get("name") or a.get("label") or ("账号 " + str(a["uid"])[:6])
                    items.append({"uid": str(a["uid"]), "label": str(label)})
    uniq = []
    seen = set()
    for it in items:
        if it["uid"] not in seen:
            seen.add(it["uid"])
            uniq.append(it)
    return uniq


def _migration_sync_state_inner(policy=None, group_info=None):
    doc = _read_policy_doc()
    mig = doc["mig_sync"]
    bound = _bound_accounts()
    bound_uids = {b["uid"] for b in bound}

    default_pol = None
    for p in doc.get("policies", []):
        if p.get("id") == doc.get("current_default_id"):
            default_pol = p
            break
    if default_pol is None:
        for p in doc.get("policies", []):
            if p.get("id") == "pol-daily":
                default_pol = p
                break
    eff_pol = policy if isinstance(policy, dict) else default_pol

    # 引用【对话迁移】里的共享圈配置（取圈内目标账号 allowed_target_uids），与命名范围 scope 解耦。
    # 总开关接管时，实际同步分组必须与总开关前置检查批准的分组一致，不能各自回退到策略 group_id 或默认硬编码组。
    gid_raw = (eff_pol or {}).get("group_id") or DEFAULT_SHARED_GROUP_ID
    group_id = str(gid_raw).strip() or DEFAULT_SHARED_GROUP_ID
    if _auto_title_master_switch() is True:
        h_approved = _HOOKS.get("title_auto_sync_group")
        if callable(h_approved):
            try:
                sg = h_approved()
                if isinstance(sg, dict) and str(sg.get("group_id") or "").strip():
                    group_id = str(sg["group_id"]).strip()
            except Exception:  # noqa: BLE001
                pass

    gi = group_info if isinstance(group_info, dict) else None
    h_targets = _HOOKS.get("group_sync_targets")
    if gi is None and callable(h_targets):
        try:
            gi = h_targets(group_id)
        except Exception as e:  # noqa: BLE001
            gi = {"ok": False, "error": str(e) or e.__class__.__name__}

    group_ok = True
    group_err = ""
    group_name = ""
    if gi is not None:
        if isinstance(gi, dict) and gi.get("ok") is True and gi.get("enabled") is not False:
            raw_targets = [str(u) for u in (gi.get("allowed_target_uids") or []) if str(u or "").strip()]
            group_name = str(gi.get("group_name") or "")
        elif isinstance(gi, dict) and gi.get("ok") is True and gi.get("enabled") is False:
            group_ok = False
            raw_targets = []
            group_err = "共享圈规则当前是停用状态"
            group_name = str(gi.get("group_name") or "")
        else:
            group_ok = False
            raw_targets = []
            if isinstance(gi, dict):
                group_err = str(gi.get("error") or "分组不存在或解析失败")
                group_name = str(gi.get("group_name") or "")
            else:
                group_err = "分组目标接口返回无效结果"
    else:
        # hook 不存在（旧隔离测试兜底）：沿用旧 mig_sync.target_uids
        raw_targets = list(mig.get("target_uids") or [])

    known_targets = []
    for u in raw_targets:
        if bound_uids and u not in bound_uids:
            continue
        if u not in known_targets:
            known_targets.append(u)

    can_enable = len(bound) >= 2
    sync_on = _policy_sync_enabled(eff_pol)
    enabled = bool(can_enable and sync_on and len(known_targets) >= 1 and group_ok)
    label_map = {b["uid"]: b["label"] for b in bound}
    target_labels = [label_map.get(u, "账号 " + u[:6]) for u in known_targets]
    if not can_enable:
        reason = "先在「账号与接力」至少绑定 2 个账号，再开启全部账号同步"
    elif not sync_on:
        if _auto_title_master_switch() is not None:
            reason = "自动命名整理总开关未开启，本次只改当前账号"
        else:
            reason = ("未勾选全部账号同步命名，本次只改当前账号"
                      if (eff_pol or {}).get("id") == "pol-sync-demo" else "当前策略只改当前账号")
    elif not group_ok:
        reason = "共享圈配置不可用：%s" % (group_err or "未知原因")
    elif len(known_targets) < 1:
        reason = "共享圈还没有目标账号，请先在「对话迁移 → 分组跟随」里设置"
    else:
        reason = ""
    scope_label = ("同步到共享圈 %d 个目标账号" % len(known_targets)) if enabled else "未开启同步"
    return {
        "ok": True,
        "enabled": enabled,
        "can_enable": can_enable,
        "reason": reason,
        "target_uids": known_targets,
        "target_labels": target_labels,
        "scope_label": scope_label,
        "bound_accounts": bound,
        "mig_sync": {"enabled": bool(mig.get("enabled")), "target_uids": known_targets, "updated_at": mig.get("updated_at", 0)},
        "managed_by": "group",
        "group_id": group_id,
        "group_name": group_name,
    }


@_safe
def migration_sync_state(policy=None):
    return _migration_sync_state_inner(policy=policy)


@_safe
def save_migration_sync(payload):
    # 方案 A：目标账号只由共享圈（分组跟随）管理；旧接口保留兼容但绝不覆写 mig_sync.target_uids，
    # 也绝不把普通策略改成开启同步。
    _ = payload
    st = _migration_sync_state_inner()
    st["ok"] = True
    st["changed"] = False
    return st


# ---------------------------------------------------------------------------
# 预览与分叉树
# ---------------------------------------------------------------------------
def _build_tree_and_meta(rows, spaces):
    """在单 uid 结果集内构建分叉树元数据、深度优先排序键、root_sid、family 标记。"""
    by_sid = {r["sid"]: r for r in rows}
    # 查 DB 补齐不在结果集内的源行（仅判断同账号还是跨账号）
    missing_parents = set()
    for r in rows:
        if r["fork_sid"] and r["fork_sid"] not in by_sid:
            missing_parents.add(r["fork_sid"])
    missing_rows = _query_wb_by_ids(list(missing_parents)) if missing_parents else {}

    parent_map = {}  # sid -> 同账号有效父 sid（仅当源在同 uid）
    root_sid_map = {}
    cross_uid_set = set()
    for r in rows:
        ps = r["fork_sid"]
        if not ps:
            parent_map[r["sid"]] = None
            continue
        p_row = by_sid.get(ps) or missing_rows.get(ps)
        if p_row is None:
            # 源行找不到（可能在其他账号或已彻底删除）：不跨号猜测，设 orphan 根
            parent_map[r["sid"]] = None
            cross_uid_set.add(r["sid"])
        else:
            p_uid = str(p_row.get("user_id") if "user_id" in p_row else p_row.get("uid") or "")
            if p_uid and p_uid == r["uid"]:
                parent_map[r["sid"]] = ps
            else:
                parent_map[r["sid"]] = None
                cross_uid_set.add(r["sid"])

    # 根 sid 与防环
    for r in rows:
        sid = r["sid"]
        cur = sid
        seen = {cur}
        root = sid
        for _ in range(10):
            p = parent_map.get(cur)
            if not p or p in seen:
                break
            seen.add(p)
            root = p
            cur = p
        root_sid_map[sid] = root

    children = {}
    for sid, p in parent_map.items():
        if p and p in by_sid:
            children.setdefault(p, []).append(sid)
    for p in children:
        children[p].sort(key=lambda s: (by_sid[s]["created_ms"], s))

    # 计算每个 sid 深度（基于 parent_map 同账号链，上限 5）
    depth_map = {}
    for r in rows:
        sid = r["sid"]
        d = 0
        cur = sid
        seen = {cur}
        while parent_map.get(cur) and parent_map[cur] not in seen:
            d += 1
            cur = parent_map[cur]
            seen.add(cur)
            if d >= 5:
                d = 5
                break
        depth_map[sid] = d

    # 哪些 sid 属于分叉家族（有分叉后代的根，或本身是 fork）
    in_family = set()
    for r in rows:
        if r["fork_sid"] or children.get(r["sid"]):
            in_family.add(r["sid"])
        root = root_sid_map[r["sid"]]
        if children.get(root):
            in_family.add(r["sid"])
            in_family.add(root)

    # DFS 顺序
    visited = set()
    ordered_sids = []

    def dfs(sid):
        if sid in visited:
            return
        visited.add(sid)
        ordered_sids.append(sid)
        for c in children.get(sid, []):
            dfs(c)

    # 顶层节点：parent 不在 by_sid 的按 created_at 升序，根节点尽量放一起（根优先，普通按时间）
    roots = [r["sid"] for r in rows if parent_map.get(r["sid"]) not in by_sid]
    roots.sort(key=lambda s: (by_sid[s]["created_ms"], s))
    # 有分支的根排前面更符合整理心智
    roots.sort(key=lambda s: (0 if children.get(s) else 1, by_sid[s]["created_ms"], s))
    for s in roots:
        dfs(s)
    for r in sorted(rows, key=lambda x: (x["created_ms"], x["sid"])):
        if r["sid"] not in visited:
            dfs(r["sid"])

    fork_seq_map = {}
    for p, c_list in children.items():
        for idx, c in enumerate(c_list):
            fork_seq_map[c] = idx + 1

    title_of = {s: by_sid[s]["display_title"] for s in by_sid}
    for ps, raw in missing_rows.items():
        title_of[ps] = raw.get("custom_title") or raw.get("title") or ""

    meta = {}
    for r in rows:
        sid = r["sid"]
        root_sid = root_sid_map[sid]
        in_fam = sid in in_family
        if r["is_auto"]:
            gk = "auto:" + (r["group_id"] or clean_prefix(r["display_title"])[:20] or "auto")
            gl = "自动任务 · " + (r["group_title"] or clean_prefix(r["display_title"]) or "定时任务")
            kind = "auto"
            kind_label = "自动任务"
        elif r["fork_sid"] or in_fam:
            if r["fork_sid"]:
                kind = "fork"
                kind_label = "分叉分支"
            else:
                kind = "root"
                kind_label = "主对话"
            gk = "fork:" + root_sid
            src_title = title_of.get(root_sid) or r["fork_src_title"] or r["display_title"]
            gl = "「%s」和它的分支" % clean_prefix(src_title)[:12]
        else:
            kind = "normal"
            kind_label = "对话"
            gk = "other"
            gl = "其他对话"
        # 分支里再分出来 note 文案在抽样后拼接
        depth = depth_map[sid]
        if depth >= 2 and kind == "fork":
            # 保留 note 前缀供后续拼
            pass
        space_name = spaces.get(r["space_id"], "")
        dt = _dt8(r["created_ms"]) or _dt.datetime.now(_TZ8)
        hour = dt.hour
        slot = "上午" if 5 <= hour <= 11 else ("下午" if 12 <= hour <= 17 else "晚上")
        proj = _short_project(r["cwd"], space_name)
        family_short_src = title_of.get(root_sid) or r["fork_src_title"] or r["display_title"]
        fam = clean_prefix(family_short_src)
        fam = re.sub(r"^(开发|编写|实现|制作)", "", fam)
        fam2 = re.sub(r"^[A-Za-z0-9]+", "", fam)
        if fam2:
            fam = fam2
        fam_short = (fam[:10] or proj) if fam else proj
        rule_topic = clean_prefix(r["display_title"])
        if kind == "fork" and root_sid != sid:
            root_clean = clean_prefix(title_of.get(root_sid) or "")
            if root_clean:
                rule_topic = root_clean
        rule_topic = rule_topic[:14] or "对话"
        ctx = {
            "date": dt.strftime("%m-%d"), "time": dt.strftime("%H:%M"), "weekday": WEEKDAY_CN[dt.weekday()],
            "slot": slot, "proj": proj, "familyName": fam_short, "kind": kind,
            "forkSeq": fork_seq_map.get(sid, 1), "done": r["status"] in ("completed", "done", "success"),
            "ruleTopic": rule_topic, "title": r["display_title"], "result": "",
        }
        meta[sid] = {
            "kind": kind, "kind_label": kind_label, "depth": min(4 if depth <= 4 else 4, depth),
            "depth_raw": depth, "group_key": gk, "group_label": gl, "root_sid": root_sid,
            "in_fork_family": in_fam, "parent_sid": parent_map.get(sid), "ctx": ctx,
            "space_name": space_name, "cross_uid_orphan": sid in cross_uid_set,
        }
    return meta, ordered_sids


def _group_scope_for_preview(policy, uid, by_sid):
    """解析共享圈在当前 uid 下的会话范围，返回 (group_sids 局部 set, JSON 可序列化 group_scope)。

    绝不因解析失败/空圈回退成全部会话或 smart。
    """
    gid = str((policy or {}).get("group_id") or DEFAULT_SHARED_GROUP_ID).strip() or DEFAULT_SHARED_GROUP_ID
    by_sid = by_sid or {}
    h = _HOOKS.get("resolve_group_scope")
    info = None
    err = ""
    if not callable(h):
        err = "共享分组解析接口未注入"
    else:
        try:
            info = h(gid, uid)
        except Exception as e:  # noqa: BLE001
            err = str(e) or e.__class__.__name__
            info = None
    if info is not None and (not isinstance(info, dict) or info.get("ok") is not True):
        if isinstance(info, dict):
            err = str(info.get("error") or "分组不存在或解析失败")
        else:
            err = "共享分组解析返回无效结果"
        info = None

    if info is None:
        return set(), {
            "group_id": gid,
            "group_name": "",
            "member_count": 0,
            "sids_count": 0,
            "matched_count": 0,
            "allowed_target_uids": [],
            "empty": True,
            "reason": "共享分组解析失败：%s；已安全地预览 0 条，不会退化为全部会话" % (err or "未知错误"),
        }

    raw_sids = {str(s) for s in (info.get("sids") or []) if s}
    group_sids = raw_sids & set(by_sid.keys())
    try:
        member_count = max(0, int(info.get("member_count") or 0))
    except Exception:  # noqa: BLE001
        member_count = 0
    sids_count = len(group_sids)
    empty = (sids_count == 0)
    allowed = []
    for u in (info.get("allowed_target_uids") or []):
        su = str(u or "").strip()
        if su and su not in allowed:
            allowed.append(su)
    if not empty:
        reason = ""
    elif member_count == 0:
        reason = "「全账号共享圈」当前未圈到任何会话，请先到【分组跟随】勾选成员或设置关键词"
    else:
        reason = ("圈内共有 %d 个会话，但当前登录账号名下暂无圈内会话；可先在【分组跟随】执行随迁，"
                  "或用上方下拉临时切到「当前账号全部对话」" % member_count)
    return group_sids, {
        "group_id": str(info.get("group_id") or gid),
        "group_name": str(info.get("group_name") or ""),
        "member_count": member_count,
        "sids_count": sids_count,
        "matched_count": 0,
        "allowed_target_uids": allowed,
        "empty": empty,
        "reason": reason,
    }


def _scope_match(policy, spec, meta_s, sid=None, group_sids=None):
    home_filter = (spec.get("home_filter") or "policy")
    kind = meta_s["kind"]
    if home_filter == "all":
        return True
    if home_filter == "forks":
        return meta_s["in_fork_family"]
    if home_filter == "autos":
        return kind == "auto"
    # home_filter == "policy"
    scope = policy.get("scope") or "smart"
    if scope in ("all", "group"):  # group 为旧值兼容：统一按当前账号全部对话处理，不再按手动成员圈过滤
        return True
    if scope == "smart":
        return kind in ("fork", "auto")
    if scope == "auto":
        return kind == "auto"
    if scope == "project":
        kw = (policy.get("project") or "").strip().lower()
        if not kw:
            return False
        hay = (meta_s.get("_cwd") or "").lower() + " " + (meta_s.get("space_name") or "").lower() + " " + meta_s["ctx"]["proj"].lower()
        return kw in hay
    if scope == "family":
        fr = (policy.get("family_root_sid") or "").strip()
        if fr:
            return meta_s["root_sid"] == fr
        fg = (policy.get("family_group") or "").strip()
        if fg and fg != "fork1":
            return meta_s["group_key"] == fg or meta_s["group_key"].endswith(fg)
        return meta_s["in_fork_family"]
    return True


def _preview_inner(spec):
    spec = spec or {}
    policy = _resolve_policy_from_spec(spec)
    include_archived = bool(spec.get("include_archived") or policy.get("_raw_include_archived"))
    include_deleted = bool(spec.get("include_deleted"))

    uid = (policy.get("uid") or "").strip() or _current_uid()
    fallback_uid = False
    if not uid:
        rows_all = _query_sessions(None, [])
        cnt = {}
        for r in rows_all:
            if r["uid"]:
                cnt[r["uid"]] = cnt.get(r["uid"], 0) + 1
        if cnt:
            uid = max(cnt.items(), key=lambda kv: kv[1])[0]
            fallback_uid = True

    clauses = []
    params = []
    if uid:
        clauses.append("user_id=?")
        params.append(uid)
    if not include_deleted:
        clauses.append("(((transport='local' OR transport IS NULL) AND " + _LIVE_SQL_FRAG +
                       ") OR (transport='cloud' AND " + _LIVE_SQL_FRAG + "))")
    if not include_archived:
        clauses.append("status != 'archived'")

    ids_filter = spec.get("ids")
    if ids_filter is not None:
        id_list = [str(x) for x in ids_filter if str(x or "").strip()]
        if not id_list:
            return _empty_preview(policy, uid, fallback_uid)
        clauses.append("id IN (%s)" % ",".join("?" for _ in id_list))
        params.extend(id_list)

    rows = _query_sessions(" AND ".join(clauses), params)
    spaces = _spaces_map()
    # 检查是否 genie 空间
    genie_spaces = {sid for sid, nm in spaces.items() if str(nm or "").strip().lower() == "genie"}
    meta_map, ordered_sids = _build_tree_and_meta(rows, spaces)
    for r in rows:
        meta_map[r["sid"]]["_cwd"] = r["cwd"]

    by_sid = {r["sid"]: r for r in rows}
    force_ids = {str(x) for x in (spec.get("force_ids") or [])}
    has_selected_param = "selected_sids" in spec and spec.get("selected_sids") is not None
    selected_param = {str(x) for x in (spec.get("selected_sids") or [])}

    rule_only = bool(policy.get("rule_only"))
    blocks = _policy_blocks(policy)
    items = []
    skipped = []
    out_of_scope = 0

    for sid in ordered_sids:
        r = by_sid[sid]
        m = meta_map[sid]
        origin = r["origin"]
        space_genie = r["space_id"] in genie_spaces
        if origin in UNSUPPORTED_ORIGINS or space_genie:
            skipped.append({
                "sid": sid, "title": r["display_title"],
                "reason": "这类小助手对话要去软件里手动改", "forceable": False,
            })
            continue

        in_scope = _scope_match(policy, spec, m, sid=sid)
        manual = _is_manual_row(r)
        if not in_scope and sid not in force_ids:
            out_of_scope += 1
            continue
        if manual and policy.get("protect_manual", True) and sid not in force_ids:
            skipped.append({
                "sid": sid, "title": r["display_title"],
                "reason": "你自己手动改过的名字（保护不动）", "forceable": True,
            })
            continue

        samp = _sample_session(r)
        note = samp["note"]
        if r["fork_sid"] and not samp["empty_fork"] and samp["anchor_found"]:
            if m["depth_raw"] >= 2:
                # 把「只看分开后聊的 N 条内容」换成「分支里再分出来的 · 只看新聊的 N 条」
                mm = re.search(r"只看分开后聊的 (\d+) 条内容", note)
                n_txt = mm.group(1) if mm else ""
                note = "分支里再分出来的 · 只看新聊的 %s 条" % n_txt if n_txt else "分支里再分出来的 · 只看新聊内容"

        is_empty_fork = bool(samp["empty_fork"])
        if manual and policy.get("protect_manual", True) and sid not in force_ids:
            skipped.append({
                "sid": sid, "title": r["display_title"],
                "reason": "你自己手动改过的名字（保护不动）", "forceable": True,
            })
            continue
        if is_empty_fork and policy.get("skip_empty", True) and sid not in force_ids:
            skipped.append({
                "sid": sid, "title": r["display_title"],
                "reason": "刚分出来还没聊，怕起得不准", "forceable": True,
            })
            continue

        ctx = dict(m["ctx"])
        rule_topic = ctx["ruleTopic"]
        src_first = samp.get("fork_first_user") or samp.get("first_user") or ""
        clean_first = _clean_plain_text(src_first)
        clean_first = re.sub(r'@"[^"]*"|@[^\s，。、：；]+', " ", clean_first)
        clean_first = re.sub(r"<[^>]+>", " ", clean_first)
        clean_first = re.sub(r"\s+", " ", clean_first).strip(" ，。、：；,.!?！？·|-")
        title_summary = clean_prefix(r["display_title"])[:20] or "日常整理"
        # 首句常带 @"文件路径" 等附件引用；不足中文主题时回退到干净的会话原标题，预览不再出现路径残段
        if len(clean_first) >= 4 and re.search(r"[\u4e00-\u9fff]", clean_first):
            placeholder_summary = clean_first[:20].rstrip("，。、：；,.!?！？ ")
        else:
            placeholder_summary = title_summary
        ctx["summary"] = _style_preview_summary(rule_topic if rule_only else placeholder_summary, policy.get("style"))
        ctx["topic"] = placeholder_summary
        ctx["short"] = placeholder_summary[:10]
        # result 简单从助手尾部或 sample 提取常见领券数量（读不到则空，绝不编造）
        m_res = re.search(r"(已领\s*\d+\s*张|今日已领过|已领\s*\d+\s*个)", samp["sample_text"] or "")
        if m_res:
            ctx["result"] = m_res.group(1).replace(" ", "")

        opts = {"rule_only": rule_only, "max_len": policy.get("max_len", 28), "cloud_result": policy.get("cloud_result", False)}
        draft = build_from_blocks(blocks, ctx, opts)
        if not draft:
            draft = (placeholder_summary or rule_topic)[:policy.get("max_len", 28)]
        # 确定性规则草稿（用规则主题，而非 AI 占位首句）：AI 归纳缺失时的兜底
        rule_ctx = dict(ctx)
        rule_ctx["summary"] = _style_preview_summary(rule_topic, policy.get("style"))
        rule_ctx["topic"] = rule_topic
        rule_ctx["short"] = rule_topic[:10]
        rule_draft = build_from_blocks(blocks, rule_ctx, opts)
        if not rule_draft:
            rule_draft = (rule_topic or placeholder_summary)[:policy.get("max_len", 28)]

        needs_ai = bool(not rule_only)
        if has_selected_param:
            selected = sid in selected_param
        else:
            selected = True
        if sid in force_ids and sid not in selected_param and not has_selected_param:
            selected = True

        item = {
            "sid": sid, "uid": r["uid"], "title": r["display_title"], "draft": draft,
            "rule_draft": rule_draft,
            "kind": m["kind"], "depth": m["depth"], "group_key": m["group_key"], "group_label": m["group_label"],
            "kind_label": m["kind_label"], "date_label": ctx["date"], "note": note,
            "transport": r["transport"], "selected": selected, "needs_ai": needs_ai,
            "has_transcript": samp["has_transcript"], "empty_fork": is_empty_fork,
        }
        # 内部计算缓存（不进 preview items 返回）
        items.append(item)
        m["_ctx_for_plan"] = ctx
        m["_sample_text"] = samp["sample_text"]
        m["_pre_title"] = r["title"]
        m["_pre_custom_title"] = r["custom_title"]
        m["_origin"] = r["origin"]

    stats = {
        "main": len(items),
        "selected_default": sum(1 for it in items if it["selected"]),
        "skipped": len(skipped),
        "out_of_scope": out_of_scope,
    }

    mig_state = _migration_sync_state_inner(policy=policy)
    replica_preview = _calc_replica_preview(items, by_sid, uid, policy, mig_state)
    return {
        "ok": True,
        "policy": policy,
        "items": items,
        "skipped": skipped,
        "out_of_scope": out_of_scope,
        "stats": stats,
        "group_scope": None,
        "replica_preview": replica_preview,
        "migration_sync": mig_state,
        "effective_models": effective_models(policy),
        "fallback_uid": fallback_uid,
        "_internal": {
            "by_sid": by_sid, "meta_map": meta_map,
            "selected_param": has_selected_param, "spec_selected": spec.get("selected_sids"),
        },
    }


def _empty_preview(policy, uid, fallback_uid, group_scope=None, mig_state=None):
    if mig_state is None or not isinstance(mig_state, dict):
        mig_state = _migration_sync_state_inner(policy=policy)
    group_scope = None
    replica_preview = _calc_replica_preview([], {}, uid, policy, mig_state)
    return {
        "ok": True, "policy": policy, "items": [], "skipped": [],
        "stats": {"main": 0, "selected_default": 0, "skipped": 0, "out_of_scope": 0},
        "out_of_scope": 0,
        "group_scope": group_scope,
        "replica_preview": replica_preview,
        "migration_sync": mig_state, "effective_models": effective_models(policy), "fallback_uid": fallback_uid,
        "_internal": {"by_sid": {}, "meta_map": {}, "selected_param": False, "spec_selected": None},
    }


def _calc_replica_preview(items, by_sid, local_uid, policy, mig_state):
    if not _policy_sync_enabled(policy):
        return {"ready": False, "reason": ("自动命名整理总开关未开启" if _auto_title_master_switch() is not None else "当前策略未开启全部账号同步"), "accounts": [], "total": 0}
    if not mig_state.get("enabled"):
        return {"ready": False, "reason": mig_state.get("reason") or "未开启同步"}
    targets = [u for u in mig_state.get("target_uids", []) if u != local_uid]
    labels = {b["uid"]: b["label"] for b in mig_state.get("bound_accounts", [])}
    src_rows = [by_sid[it["sid"]] for it in items if it.get("sid") in by_sid]
    ldb = _read_lineage_ro()
    try:
        batch_map = _match_replicas_for_sources_batch(src_rows, targets, ldb)
    finally:
        if ldb is not None:
            ldb.close()
    accounts = []
    total = 0
    for tu in targets:
        will = 0
        for it in items:
            src = by_sid.get(it["sid"])
            if not src:
                continue
            mm = batch_map.get((it["sid"], tu)) or {"candidates": [], "ambiguous": False}
            if mm["ambiguous"]:
                continue
            for cand in mm["candidates"]:
                if policy.get("replica_manual", "keep") == "keep":
                    ct = (cand.get("custom_title") or "").strip()
                    if ct and not FORK_DEFAULT_RE.match(ct):
                        continue
                disp = cand.get("custom_title") or cand.get("title") or ""
                if disp != it["draft"]:
                    will += 1
        accounts.append({"uid": tu, "label": labels.get(tu, "账号 " + tu[:6]), "will_sync": will})
        total += will
    return {"ready": True, "accounts": accounts, "total": total}


@_safe
def preview_titles(spec):
    """纯内存计算，绝不写磁盘文件、绝不写任何 SQLite 表。"""
    res = _preview_inner(spec)
    res.pop("_internal", None)
    return res


# ---------------------------------------------------------------------------
# 账本 lineage.db（仅 title_batch / title_item）
# ---------------------------------------------------------------------------
_LEDGER_SCHEMA = """
CREATE TABLE IF NOT EXISTS title_batch (
    id TEXT PRIMARY KEY,
    plan_id TEXT NOT NULL,
    policy_id TEXT,
    pol_name TEXT,
    via TEXT,
    status TEXT,
    created_at INTEGER,
    updated_at INTEGER,
    summary_json TEXT
);
CREATE TABLE IF NOT EXISTS title_item (
    batch_id TEXT NOT NULL,
    sid TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'local_primary',
    target_uid TEXT NOT NULL DEFAULT '',
    transport TEXT,
    pre_title TEXT,
    pre_custom_title TEXT,
    pre_hash TEXT,
    new_title TEXT,
    post_title TEXT,
    post_custom_title TEXT,
    post_hash TEXT,
    status TEXT,
    error_code TEXT,
    error_msg TEXT,
    updated_at INTEGER,
    PRIMARY KEY (batch_id, sid, role, target_uid)
);
"""

_ITEM_COLS = [
    "batch_id", "sid", "role", "target_uid", "transport", "pre_title", "pre_custom_title", "pre_hash",
    "new_title", "post_title", "post_custom_title", "post_hash", "status", "error_code", "error_msg", "updated_at",
]


@contextlib.contextmanager
def _ledger_rw():
    path = lineage_db()
    d = os.path.dirname(path)
    if d:
        os.makedirs(d, exist_ok=True)
    con = sqlite3.connect(path, timeout=5)
    con.isolation_level = None
    try:
        con.execute("BEGIN IMMEDIATE")
        for stmt in _LEDGER_SCHEMA.strip().split(";"):
            s = stmt.strip()
            if s:
                con.execute(s)
        yield con
        con.execute("COMMIT")
    except Exception:
        try:
            con.execute("ROLLBACK")
        except Exception:  # noqa: BLE001
            pass
        raise
    finally:
        con.close()


def _upsert_ledger_batch(con, plan_id, policy, via, status, created_at, summary_obj):
    now = _now_ms()
    row = con.execute("SELECT created_at FROM title_batch WHERE id=?", (plan_id,)).fetchone()
    cat = row[0] if row and row[0] else (created_at or now)
    summary_json = json.dumps(summary_obj or {}, ensure_ascii=False)
    con.execute(
        "INSERT OR REPLACE INTO title_batch (id, plan_id, policy_id, pol_name, via, status, created_at, updated_at, summary_json) "
        "VALUES (?,?,?,?,?,?,?,?,?)",
        (plan_id, plan_id, policy.get("id"), policy.get("name"), via, status, int(cat), now, summary_json),
    )


def _upsert_ledger_item(con, item):
    now = _now_ms()
    target_uid = item.get("target_uid") or ""
    role = item.get("role") or "local_primary"
    sid = item["sid"]
    batch_id = item["batch_id"]
    # 保留原始 pre_* 以防后续状态更新覆盖回滚点
    old = con.execute(
        "SELECT pre_title, pre_custom_title, pre_hash, created_at FROM title_item WHERE batch_id=? AND sid=? AND role=? AND target_uid=?",
        (batch_id, sid, role, target_uid),
    ).fetchone() if _has_col(con, "title_item", "created_at") else con.execute(
        "SELECT pre_title, pre_custom_title, pre_hash FROM title_item WHERE batch_id=? AND sid=? AND role=? AND target_uid=?",
        (batch_id, sid, role, target_uid),
    ).fetchone()
    vals = {
        "batch_id": batch_id, "sid": sid, "role": role, "target_uid": target_uid,
        "transport": item.get("transport") or "local",
        "pre_title": item.get("pre_title"), "pre_custom_title": item.get("pre_custom_title"), "pre_hash": item.get("pre_hash"),
        "new_title": item.get("new_title"), "post_title": item.get("post_title"), "post_custom_title": item.get("post_custom_title"),
        "post_hash": item.get("post_hash"), "status": item.get("status") or "prepared",
        "error_code": item.get("error_code"), "error_msg": item.get("error_msg"), "updated_at": now,
    }
    if old is not None:
        vals["pre_title"] = old[0] if old[0] is not None else vals["pre_title"]
        vals["pre_custom_title"] = old[1] if old[1] is not None else vals["pre_custom_title"]
        vals["pre_hash"] = old[2] if old[2] is not None else vals["pre_hash"]
    con.execute(
        "INSERT OR REPLACE INTO title_item (%s) VALUES (%s)" % (", ".join(_ITEM_COLS), ",".join("?" for _ in _ITEM_COLS)),
        tuple(vals[c] for c in _ITEM_COLS),
    )


def _has_col(con, table, col):
    try:
        return col in [r[1] for r in con.execute("PRAGMA table_info(%s)" % table).fetchall()]
    except Exception:  # noqa: BLE001
        return False


def _apply_cloud_title_meta(con, sid, source=1):
    """写 sessions.session_settings 里的云标题元数据。

    对齐官方 `setCloudTitleMetadataSql`：`cloudTitleSource`（1=用户定义 / 2=生成）
    与 `cloudTitleUpdatedAt`（毫秒时间戳）。合法 JSON 保留其他既有字段；空 / NULL /
    非法 JSON 兜底为仅含这两个字段的对象。无 `session_settings` 列的旧库跳过。
    元数据写入是 best-effort：失败不阻断标题主写入。
    """
    try:
        if not _has_col(con, "sessions", "session_settings"):
            return
        ts = _now_ms()
        con.execute(
            """UPDATE sessions SET session_settings = CASE
                   WHEN session_settings IS NULL OR session_settings = ''
                       THEN json_object('cloudTitleSource', ?, 'cloudTitleUpdatedAt', ?)
                   WHEN json_valid(session_settings)
                       THEN json_set(session_settings, '$.cloudTitleSource', ?, '$.cloudTitleUpdatedAt', ?)
                   ELSE json_object('cloudTitleSource', ?, 'cloudTitleUpdatedAt', ?)
               END WHERE id=?""",
            (source, ts, source, ts, source, ts, sid))
    except Exception:  # noqa: BLE001
        pass


def _ledger_update_local_item(plan_id, sid, **fields):
    with _ledger_rw() as con:
        row = con.execute(
            "SELECT * FROM title_item WHERE batch_id=? AND sid=? AND role='local_primary' AND target_uid=''",
            (plan_id, sid),
        ).fetchone()
        if row:
            cols = [r[1] for r in con.execute("PRAGMA table_info(title_item)").fetchall()]
            d = dict(zip(cols, row))
            d.update(fields)
            _upsert_ledger_item(con, d)


# ---------------------------------------------------------------------------
# 跨进程文件写锁与备份
# ---------------------------------------------------------------------------
@contextlib.contextmanager
def _write_lock(timeout=5.0):
    lock_path = os.path.join(data_dir(), "title-write.lock")
    d = os.path.dirname(lock_path)
    if d:
        os.makedirs(d, exist_ok=True)
    f = open(lock_path, "a+b")
    acquired = False
    deadline = time.time() + timeout
    try:
        if os.name == "nt":
            import msvcrt
            f.seek(0)
            if f.tell() == 0:
                f.write(b"\0")
                f.flush()
            while time.time() < deadline:
                try:
                    f.seek(0)
                    msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
                    acquired = True
                    break
                except OSError:
                    time.sleep(0.06)
            if not acquired:
                raise _TitleError("DB_LOCKED", "另一个改名任务正在写库，请稍后再试")
        else:
            import fcntl
            fcntl.flock(f.fileno(), fcntl.LOCK_EX)
            acquired = True
        yield
    finally:
        try:
            if acquired and os.name == "nt":
                import msvcrt
                f.seek(0)
                msvcrt.locking(f.fileno(), msvcrt.LK_UNL, 1)
            elif acquired:
                import fcntl
                fcntl.flock(f.fileno(), fcntl.LOCK_UN)
        except Exception:  # noqa: BLE001
            pass
        try:
            f.close()
        except Exception:  # noqa: BLE001
            pass


def _backup_workbuddy(tag):
    bdir = backups_dir()
    os.makedirs(bdir, exist_ok=True)
    ts = _dt.datetime.now(_TZ8).strftime("%Y%m%d-%H%M%S")
    dst = os.path.join(bdir, "workbuddy-title-%s-%s.db" % (tag, ts))
    hook_bk = _HOOKS.get("backup_db") or _HOOKS.get("_backup_db")
    if callable(hook_bk):
        try:
            hook_bk(dst)
            if os.path.exists(dst):
                return dst
        except Exception:
            if os.path.exists(dst):
                return dst
            raise
    src = _connect_ro(db_file())
    out = sqlite3.connect(dst)
    try:
        src.backup(out)
    finally:
        out.close()
        src.close()
    return dst


def _best_effort_instance_cache(updates):
    """updates: [(sid, title, custom_title), ...] 更新 lineage.db instance 缓存，不阻塞主流程。"""
    if not updates:
        return
    try:
        path = lineage_db()
        if not os.path.exists(path):
            return
        con = sqlite3.connect(path, timeout=3)
        try:
            if _table_exists(con, "instance") and _has_col(con, "instance", "custom_title"):
                for sid, t, ct in updates:
                    con.execute("UPDATE instance SET title=?, custom_title=? WHERE sid=?", (t, ct, sid))
                con.commit()
        finally:
            con.close()
    except Exception:  # noqa: BLE001
        pass


# ---------------------------------------------------------------------------
# 计划任务创建、查询、归纳写入
# ---------------------------------------------------------------------------
def _jobs_dir():
    return os.path.join(data_dir(), "title-jobs")


def _job_path(plan_id):
    pid = str(plan_id or "")
    if not re.match(r"^[A-Za-z0-9_-]{1,80}$", pid):
        raise _TitleError("INVALID_PLAN_ID", "任务编号格式不对")
    return os.path.join(_jobs_dir(), pid + ".json")


def _load_job(plan_id):
    p = _job_path(plan_id)
    if not os.path.exists(p):
        raise _TitleError("PLAN_NOT_FOUND", "找不到这个命名任务（%s），请重新生成预览" % plan_id)
    data = _read_json_file(p, None)
    if not isinstance(data, dict):
        raise _TitleError("PLAN_NOT_FOUND", "任务文件读取失败，请重新生成预览")
    return data


def _save_job(job):
    job["updated_at"] = _now_ms()
    _write_json_atomic(_job_path(job["plan_id"]), job)


def _clean_draft_title(text):
    s = re.sub(r"\s+", " ", str(text or "").replace("\r", " ").replace("\n", " ")).strip()
    return s[:200]


def _gen_plan_id():
    alphabet = "abcdefghijklmnopqrstuvwxyz0123456789"
    suffix = "".join(secrets.choice(alphabet) for _ in range(6))
    return "tl-%s-%s" % (_dt.datetime.now(_TZ8).strftime("%Y%m%d"), suffix)


@_safe
def create_plan(spec):
    spec = spec or {}
    if not isinstance(spec, dict):
        return _err("BAD_JSON", "参数必须是对象")
    raw_edits = spec.get("edits")
    if raw_edits is not None and not isinstance(raw_edits, list):
        return _err("BAD_JSON", "edits 必须是 [{sid, draft}] 数组")
    if isinstance(raw_edits, list) and any(not isinstance(e, dict) or not e.get("sid") for e in raw_edits):
        return _err("BAD_JSON", "edits 元素必须是含 sid 的对象：[{sid, draft}]")
    pv = _preview_inner(spec)
    policy = pv["policy"]
    with _STATE_LOCK:
        for _ in range(10):
            plan_id = _gen_plan_id()
            if not os.path.exists(os.path.join(_jobs_dir(), plan_id + ".json")):
                break
        pv_internal = pv["_internal"]
        meta_map = pv_internal["meta_map"]
        req_mode = str(spec.get("edits_mode") or "").strip() == "requirement"
        edits_map = {}
        for e in (raw_edits or []):
            if isinstance(e, dict) and e.get("sid"):
                val = e.get("draft", e.get("title", ""))
                cd = _clean_draft_title(val)
                if cd:
                    edits_map[str(e["sid"])] = cd

        selected_sids = spec.get("selected_sids")
        selected_set = {str(x) for x in (selected_sids or [])} if selected_sids is not None else None

        rule_only = bool(policy.get("rule_only"))
        has_any_req = req_mode and bool(edits_map)
        status = "drafted" if (rule_only and not has_any_req) else "prepared"
        job_items = []
        preview_out = []
        samples = {}
        render_ctx = {}
        for it in pv["items"]:
            sid = it["sid"]
            m = meta_map[sid]
            manual_edit = (sid in edits_map) and (not req_mode)
            has_req = req_mode and (sid in edits_map)
            user_req = edits_map[sid] if has_req else ""
            draft = edits_map[sid] if (manual_edit or has_req) else it["draft"]
            sel = (sid in selected_set) if selected_set is not None else it["selected"]
            needs_ai_eff = True if has_req else (False if manual_edit else bool(it["needs_ai"]))
            new_it = dict(it)
            new_it["draft"] = draft
            new_it["selected"] = sel
            new_it["needs_ai"] = needs_ai_eff
            new_it["manual_edit"] = manual_edit
            new_it["user_requirement"] = user_req
            preview_out.append(new_it)

            pre_t = m["_pre_title"]
            pre_ct = m["_pre_custom_title"]
            it_status = "pending_ai" if needs_ai_eff else "drafted"
            job_items.append({
                "sid": sid, "uid": it["uid"], "transport": it["transport"], "kind": it["kind"],
                "role": "local_primary", "title": it["title"],
                "pre_title": pre_t, "pre_custom_title": pre_ct, "pre_hash": title_hash(pre_t, pre_ct),
                "draft": draft, "new_title": draft, "rule_draft": it.get("rule_draft") or draft, "kind_label": it["kind_label"],
                "needs_ai": needs_ai_eff, "status": it_status, "manual_edit": manual_edit,
                "user_requirement": user_req,
                "error_code": None, "error_msg": None, "selected": sel, "skip_reason": "",
            })
            render_ctx[sid] = m["_ctx_for_plan"]
            if it["transport"] == "local" and m.get("_sample_text"):
                samples[sid] = m["_sample_text"]

        now = _now_ms()
        job = {
            "plan_id": plan_id, "status": status, "policy": policy, "created_at": now, "updated_at": now,
            "edits_mode": ("requirement" if req_mode else "manual_lock"),
            "items": job_items, "skipped": pv["skipped"], "samples": samples, "render_ctx": render_ctx,
            "replica_summary": None, "replica_sync_done": False, "via": None,
            "web_run": {"state": "idle", "stage": "", "done": 0, "total": 0, "message": ""},
        }
        _save_job(job)
        stats = {
            "main": len(preview_out),
            "selected_default": sum(1 for it in preview_out if it["selected"]),
            "skipped": len(pv["skipped"]),
        }
        with _ledger_rw() as con:
            _upsert_ledger_batch(con, plan_id, policy, "plan", status, now, {
                "pol_name": policy["name"], "count": stats["selected_default"], "via": "plan",
            })
            for ji in job_items:
                if ji["selected"]:
                    _upsert_ledger_item(con, {
                        "batch_id": plan_id, "sid": ji["sid"], "role": "local_primary", "target_uid": "",
                        "transport": ji["transport"], "pre_title": ji["pre_title"],
                        "pre_custom_title": ji["pre_custom_title"], "pre_hash": ji["pre_hash"],
                        "new_title": ji["draft"], "status": "drafted" if (rule_only or ji.get("manual_edit")) else "prepared",
                    })

    return {
        "ok": True, "plan_id": plan_id, "status": status, "items": preview_out, "stats": stats,
        "replica_preview": pv["replica_preview"], "policy": policy, "effective_models": pv["effective_models"],
        "report": "已生成 %d 条待整理草稿（选中 %d 条），未修改任何会话" % (len(preview_out), stats["selected_default"]),
    }


@_safe
def get_plan(plan_id):
    job = _load_job(plan_id)
    items = []
    sc = {k: 0 for k in ("total", "pending_ai", "prepared", "drafted", "queued", "applied", "unchanged",
                         "failed", "skipped", "rolled_back")}
    sc["total"] = len(job.get("items", []))
    for it in job.get("items", []):
        st = it.get("status") or "prepared"
        if st in sc:
            sc[st] += 1
        items.append({
            "sid": it["sid"], "title": it.get("pre_custom_title") or it.get("pre_title") or it.get("title") or "",
            "orig_title": it.get("pre_custom_title") or it.get("pre_title") or it.get("title") or "",
            "needs_ai": bool(it.get("needs_ai")),
            "draft": it.get("draft") or "", "status": st, "error_code": it.get("error_code"),
            "error_msg": it.get("error_msg"), "transport": it.get("transport"), "selected": bool(it.get("selected")),
            "user_requirement": it.get("user_requirement") or "", "manual_edit": bool(it.get("manual_edit")),
        })
    sc["skipped"] += len(job.get("skipped") or [])
    return {
        "ok": True, "plan_id": job["plan_id"], "status": job.get("status"), "policy": job.get("policy"),
        "items": items, "summary_counts": sc, "sync_summary": job.get("replica_summary"),
        "web_run": job.get("web_run") or {"state": "idle", "stage": "", "done": 0, "total": 0, "message": ""},
        "report": "任务状态：%s" % (job.get("status") or ""),
    }


@_safe
def draft_plan(plan_id, drafts):
    if not isinstance(drafts, list) or any(not isinstance(d, dict) for d in drafts):
        return _err("BAD_JSON", "drafts 必须是 [{sid, ...}] 数组")
    max_len = 28
    with _STATE_LOCK:
        job = _load_job(plan_id)
        policy = job.get("policy") or {}
        try:
            max_len = max(1, int(policy.get("max_len", 28)))
        except Exception:  # noqa: BLE001
            max_len = 28
        blocks = _policy_blocks(policy)
        opts = {"rule_only": bool(policy.get("rule_only")), "max_len": policy.get("max_len", 28),
                "cloud_result": bool(policy.get("cloud_result"))}
        draft_map = {}
        for d in drafts:
            if d.get("sid"):
                draft_map[str(d["sid"])] = d

        protected_statuses = ("applied", "unchanged", "rolled_back", "rollback_queued")
        has_applied_item = any(it.get("status") in ("applied", "unchanged") for it in job.get("items", []))
        changed = []
        count = 0
        for it in job.get("items", []):
            sid = it["sid"]
            if not it.get("selected") or sid not in draft_map:
                continue
            if it.get("status") in protected_statuses:
                continue
            d = draft_map[sid]
            has_explicit_title = isinstance(d.get("title"), str) and bool(d["title"].strip())
            if it.get("manual_edit") and not has_explicit_title:
                # 网页手改锁定的完整标题不允许被 AI summary 套模板覆盖（仅显式 title 才允许更新）
                continue
            new_draft = ""
            if isinstance(d.get("summary"), str) and d["summary"].strip():
                ctx = dict((job.get("render_ctx") or {}).get(sid) or {})
                s_clean = re.sub(r"\s+", " ", d["summary"]).strip()[:120]
                ctx["summary"] = s_clean
                ctx["topic"] = s_clean
                ctx["short"] = s_clean[:12]
                new_draft = build_from_blocks(blocks, ctx, opts)
            if not new_draft and has_explicit_title:
                new_draft = _clean_draft_title(d["title"])
            if not new_draft:
                continue
            new_draft = _safe_truncate_title(_clean_draft_title(new_draft), max_len) or _clean_draft_title(new_draft)[:max_len]
            if not new_draft:
                continue
            it["draft"] = new_draft
            it["new_title"] = new_draft
            it["needs_ai"] = False
            it["status"] = "drafted"
            it["error_code"] = None
            it["error_msg"] = None
            count += 1
            changed.append((sid, new_draft))

        if count == 0:
            return _err("DRAFT_NO_MATCH", "没有可写入的归纳草稿（drafts 为空、sid 均不属于该计划或条目已定稿不可重复起草）")

        if not has_applied_item:
            job["status"] = "drafted"
        _save_job(job)
        with _ledger_rw() as con:
            for sid, nd in changed:
                con.execute(
                    "UPDATE title_item SET new_title=?, status='drafted', updated_at=? "
                    "WHERE batch_id=? AND sid=? AND role='local_primary' AND target_uid='' "
                    "AND status NOT IN ('applied','unchanged','rolled_back','rollback_queued')",
                    (nd, _now_ms(), plan_id, sid))
            if not has_applied_item:
                con.execute("UPDATE title_batch SET status='drafted', updated_at=? WHERE id=?", (_now_ms(), plan_id))

    return {"ok": True, "plan_id": plan_id, "drafted": count, "report": "已把 %d 条 AI 主题拼成完整标题" % count}


@_safe
def context_pack(plan_id):
    job = _load_job(plan_id)
    policy = job.get("policy") or {}
    em = effective_models(policy)
    samples = job.get("samples") or {}
    need = []
    for it in job.get("items", []):
        if not it.get("selected"):
            continue
        if it.get("status") == "drafted" and not it.get("needs_ai"):
            continue
        if not it.get("needs_ai") and it.get("status") != "pending_ai":
            continue
        ctx = (job.get("render_ctx") or {}).get(it["sid"]) or {}
        rule_draft = it.get("rule_draft") or it.get("draft") or ""
        need.append({
            "sid": it["sid"], "kind_label": it.get("kind_label") or "对话",
            "current_title": it.get("pre_custom_title") or it.get("pre_title") or "",
            "rule_draft": rule_draft, "sample_text": samples.get(it["sid"], ""),
            "user_requirement": it.get("user_requirement") or "",
        })
        _ = ctx
    return {
        "ok": True, "plan_id": plan_id, "status": job.get("status"), "policy": policy,
        "style": policy.get("style") or "clean",
        "style_hint": STYLE_SYS_HINTS.get(policy.get("style"), STYLE_SYS_HINTS["clean"]),
        "effective_models": {"rule_only": em["rule_only"], "chain": em["chain"], "notes": em["notes"]},
        "need_ai_items": need, "total_need_ai": len(need),
        "user_req_count": sum(1 for x in need if x.get("user_requirement")),
        "max_len": policy.get("max_len", 28),
        "report": "还有 %d 条选中会话需要归纳主题短语" % len(need),
    }


# ---------------------------------------------------------------------------
# 应用、记录结果与回滚
# ---------------------------------------------------------------------------
def _selected_work_items(job):
    out = []
    for it in job.get("items", []):
        if it.get("selected") and not it.get("skip_reason"):
            out.append(it)
    return out


@_safe
def apply_plan(plan_id, via="prepare", edits=None, selected_sids=None, confirmed=False, allow_while_client_running=False):
    via = via or "prepare"
    if via == "sqlite" and not confirmed:
        return _err("CONFIRM_REQUIRED", "直接写本地数据库前需要先确认")
    if via not in ("prepare", "sqlite"):
        return _err("INVALID_VIA", "不支持的写回方式：%s" % via)
    if edits is not None and not isinstance(edits, list):
        return _err("BAD_JSON", "edits 必须是 [{sid, draft}] 数组")
    if isinstance(edits, list) and any(not isinstance(e, dict) or not e.get("sid") for e in edits):
        return _err("BAD_JSON", "edits 元素必须是含 sid 的对象")

    with _STATE_LOCK:
        job = _load_job(plan_id)
        # 合并手改和勾选
        if edits:
            emap = {}
            for e in edits:
                if isinstance(e, dict) and e.get("sid"):
                    val = e.get("draft", e.get("title", ""))
                    cd = _clean_draft_title(val)
                    if cd:
                        emap[str(e["sid"])] = cd
            for it in job.get("items", []):
                if it["sid"] in emap and it.get("status") not in ("applied", "unchanged", "rolled_back", "rollback_queued"):
                    it["draft"] = emap[it["sid"]]
                    it["new_title"] = emap[it["sid"]]
                    it["needs_ai"] = False
                    if it.get("status") in ("pending_ai", "prepared"):
                        it["status"] = "drafted"
        if selected_sids is not None:
            if not isinstance(selected_sids, list):
                return _err("BAD_JSON", "selected_sids 必须是数组")
            sset = {str(x) for x in selected_sids}
            for it in job.get("items", []):
                it["selected"] = it["sid"] in sset
        _save_job(job)

    cur_uid = _current_uid()

    if via == "prepare":
        with _STATE_LOCK:
            job = _load_job(plan_id)
            mcp_calls = []
            skipped = []
            queued_sids = []
            skipped_pending_ai = 0
            for it in _selected_work_items(job):
                if it.get("needs_ai") and it.get("status") not in ("drafted",):
                    skipped_pending_ai += 1
                    skipped.append({"sid": it["sid"], "reason": "PENDING_AI_NOT_DRAFTED",
                                    "message": "待 AI 归纳，尚未执行 titles draft 定稿"})
                    continue
                draft = _clean_draft_title(it.get("draft"))
                if not draft:
                    skipped.append({"sid": it["sid"], "reason": "新标题为空，已跳过"})
                    continue
                it["draft"] = draft
                if cur_uid and it.get("uid") != cur_uid:
                    skipped.append({"sid": it["sid"], "reason": "非当前登录账号，官方工具改不到；可在策略里开启账号同步或切号处理"})
                    continue
                it["status"] = "queued"
                it["new_title"] = draft
                mcp_calls.append({"conversationId": it["sid"], "title": draft})
                queued_sids.append(it["sid"])
            job["status"] = "queued" if mcp_calls else (job.get("status") or "prepared")
            job["via"] = "mcp"
            _save_job(job)
            with _ledger_rw() as con:
                for sid in queued_sids:
                    con.execute(
                        "UPDATE title_item SET status='queued', updated_at=? WHERE batch_id=? AND sid=? AND role='local_primary'",
                        (_now_ms(), plan_id, sid))
                _upsert_ledger_batch(con, plan_id, job.get("policy") or {}, "mcp", "queued" if mcp_calls else job["status"],
                                     job.get("created_at"), {"pol_name": (job.get("policy") or {}).get("name"), "count": len(mcp_calls)})
        report = "已生成 %d 条官方改名参数，请在会话里让 AI 调用官方改名工具执行" % len(mcp_calls)
        if skipped_pending_ai:
            report += "（%d 条待 AI 归纳项未生成参数，请先执行 titles draft）" % skipped_pending_ai
        return {"ok": True, "via": "mcp", "plan_id": plan_id, "mcp_calls": mcp_calls, "skipped": skipped,
                "skipped_pending_ai": skipped_pending_ai, "report": report}

    # via == sqlite
    if not cur_uid:
        return _err("CURRENT_UID_REQUIRED", "无法确认当前登录账号 uid，拒绝直写会话库")
    if _client_running() and not allow_while_client_running:
        return _err("CLIENT_RUNNING_CONFIRM_REQUIRED",
                    "客户端正在运行，直接写库不会立即刷新界面内存，需重开列表或重启软件才完全显示；确认继续或改用 AI 官方工具")

    with _STATE_LOCK:
        job = _load_job(plan_id)
    skipped = []
    candidates = []
    skipped_pending_ai = 0
    for it in _selected_work_items(job):
        if it.get("needs_ai") and it.get("status") not in ("drafted",):
            skipped_pending_ai += 1
            skipped.append({"sid": it["sid"], "reason": "PENDING_AI_NOT_DRAFTED",
                            "code": "PENDING_AI_NOT_DRAFTED", "message": "待 AI 归纳，请先执行 titles draft"})
            continue
        draft = _clean_draft_title(it.get("draft") or it.get("new_title"))
        if not draft:
            skipped.append({"sid": it["sid"], "reason": "新标题为空，已跳过"})
            continue
        it["draft"] = draft
        if it.get("transport") != "local":
            skipped.append({"sid": it["sid"], "reason": "云端任务请用 AI 官方工具改"})
            continue
        if it.get("uid") != cur_uid:
            skipped.append({"sid": it["sid"], "reason": "非当前登录账号，请通过账号同步通道处理", "code": "UID_MISMATCH"})
            continue
        candidates.append(it)

    counts = {"applied": 0, "unchanged": 0, "failed": 0, "skipped": len(skipped)}
    cache_updates = []
    applied_sids = set()
    guard_mismatch_sids = set()
    hard_failed = 0

    if candidates:
        with _write_lock(timeout=5.0):
            _backup_workbuddy("apply")
            con = _connect_rw(db_file())
            try:
                con.execute("BEGIN IMMEDIATE")
                for it in candidates:
                    sid = it["sid"]
                    row = con.execute(
                        "SELECT title, custom_title, user_id, transport, deleted_at FROM sessions WHERE id=?",
                        (sid,)).fetchone()
                    new_t = it["draft"]
                    if (not row or str(row[2] or "") != cur_uid or row[3] not in ("local", None)
                            or not _is_live_deleted_at(row[4])):
                        counts["skipped"] += 1
                        skipped.append({"sid": sid, "reason": "会话已不属于当前账号或已删除/非本地，已安全跳过",
                                        "code": "ACCOUNT_OR_STATE_CHANGED"})
                        continue
                    old_t, old_ct = row[0], row[1]
                    cur_hash = title_hash(old_t, old_ct)
                    was_applied = bool(it.get("post_hash"))
                    same_as_target = (old_t == new_t and (old_ct or "") == new_t)
                    # 已应用幂等：当前库内已是上次应用结果（post_hash 匹配）或本次目标标题
                    if (was_applied and cur_hash == it.get("post_hash")) or (was_applied and same_as_target):
                        if it.get("status") not in ("applied", "unchanged"):
                            it["status"] = "applied"
                        it["new_title"] = old_t if old_t == new_t else it.get("new_title")
                        it["post_title"], it["post_custom_title"] = old_t, old_ct
                        counts["unchanged"] += 1
                        continue
                    if cur_hash != it.get("pre_hash") and not same_as_target:
                        counts["failed"] += 1
                        guard_mismatch_sids.add(sid)
                        skipped.append({"sid": sid, "reason": "guard_mismatch", "code": "guard_mismatch",
                                        "message": "这条会话在你预览后又被改过，已安全跳过"})
                        if was_applied:
                            # 此前已成功应用过：不抹掉账本里的 applied 回执记录，只记录本次未写入说明
                            it["last_apply_note"] = "当前标题与上次应用结果不一致，本次未改动"
                        else:
                            it["status"] = "skipped"
                            it["error_code"] = "guard_mismatch"
                            it["error_msg"] = "当前标题与计划时不一致，已跳过"
                        continue
                    if same_as_target:
                        it["status"] = "applied"
                        it["new_title"] = new_t
                        it["post_title"] = old_t
                        it["post_custom_title"] = old_ct
                        it["post_hash"] = cur_hash
                        counts["unchanged"] += 1
                        applied_sids.add(sid)
                        continue
                    cur_w = con.execute(
                        "UPDATE sessions SET title=?, custom_title=? WHERE id=? AND user_id=?",
                        (new_t, new_t, sid, cur_uid))
                    if cur_w.rowcount != 1:
                        hard_failed += 1
                        counts["failed"] += 1
                        it["status"] = "failed" if not was_applied else it.get("status")
                        it["error_code"] = "WRITE_CONFLICT"
                        it["error_msg"] = "写库时归属发生变化，未写入"
                        skipped.append({"sid": sid, "reason": "写库时归属发生变化，未写入", "code": "WRITE_CONFLICT"})
                        continue
                    _apply_cloud_title_meta(con, sid, 1)
                    it["status"] = "applied"
                    it["new_title"] = new_t
                    it["post_title"] = new_t
                    it["post_custom_title"] = new_t
                    it["post_hash"] = title_hash(new_t, new_t)
                    it["error_code"] = None
                    it["error_msg"] = None
                    it.pop("external_edit", None)
                    counts["applied"] += 1
                    applied_sids.add(sid)
                    cache_updates.append((sid, new_t, new_t))
                con.execute("COMMIT")
            except Exception as e:  # noqa: BLE001
                try:
                    con.execute("ROLLBACK")
                except Exception:  # noqa: BLE001
                    pass
                return _err("DB_WRITE_FAILED", "写回数据库失败，已回滚未改动：%s" % str(e))
            finally:
                con.close()

    policy = job.get("policy") or {}
    with _ledger_rw() as lcon:
        for it in job.get("items", []):
            if it["sid"] in applied_sids:
                _upsert_ledger_item(lcon, {
                    "batch_id": plan_id, "sid": it["sid"], "role": "local_primary", "target_uid": "",
                    "transport": it.get("transport") or "local", "pre_title": it.get("pre_title"),
                    "pre_custom_title": it.get("pre_custom_title"), "pre_hash": it.get("pre_hash"),
                    "new_title": it.get("new_title"), "post_title": it.get("post_title"),
                    "post_custom_title": it.get("post_custom_title"), "post_hash": it.get("post_hash"),
                    "status": "applied",
                })
            elif it["sid"] in guard_mismatch_sids and not it.get("post_hash"):
                lcon.execute(
                    "UPDATE title_item SET status='skipped', error_code='guard_mismatch', error_msg=?, updated_at=? "
                    "WHERE batch_id=? AND sid=? AND role='local_primary' AND status NOT IN ('applied','unchanged')",
                    (it.get("error_msg"), _now_ms(), plan_id, it["sid"]))
        lcounts = {r[0]: r[1] for r in lcon.execute(
            "SELECT status, COUNT(*) FROM title_item WHERE batch_id=? AND role='local_primary' GROUP BY status",
            (plan_id,)).fetchall()}

    ledger_done = (lcounts.get("applied", 0) or 0) + (lcounts.get("unchanged", 0) or 0)
    sel_count = sum(1 for x in job.get("items", []) if x.get("selected") and not x.get("skip_reason"))
    if ledger_done == 0:
        job["status"] = "failed" if hard_failed > 0 else "drafted"
    elif ledger_done >= max(1, sel_count) and skipped_pending_ai == 0 and counts["failed"] == 0:
        job["status"] = "applied"
    else:
        job["status"] = "partial"
    job["via"] = "sqlite"
    with _STATE_LOCK:
        _save_job(job)
    with _ledger_rw() as lcon:
        _upsert_ledger_batch(lcon, plan_id, policy, "sqlite", job["status"], job.get("created_at"), {
            "pol_name": policy.get("name"), "count": counts["applied"], "summary": counts,
        })

    _invalidate_insights()
    _best_effort_instance_cache(cache_updates)

    replica_summary = None
    replica_sync_ok = None
    replica_sync_error = None
    if _policy_sync_enabled(policy) and (counts["applied"] + counts["unchanged"]) > 0:
        # 隐式副本同步不绕过客户端运行保护（allow_while_client_running 默认 False），失败如实经 replica_sync_ok/error 返回
        rep = sync_replicas(plan_id, replica_manual=policy.get("replica_manual"), dry_run=False, confirmed=True)
        replica_summary = rep
        replica_sync_ok = bool(isinstance(rep, dict) and rep.get("ok"))
        if not replica_sync_ok:
            replica_sync_error = str(((rep or {}).get("error") or {}).get("message") or (rep or {}).get("report") or "副本同步失败")
        with _STATE_LOCK:
            job2 = _load_job(plan_id)
            job2["replica_summary"] = rep
            job2["replica_sync_done"] = replica_sync_ok
            _save_job(job2)

    report = "本机直接写库完成：成功 %d 个，原本一致 %d 个，失败 %d 个，跳过 %d 个" % (
        counts["applied"], counts["unchanged"], counts["failed"], counts["skipped"])
    if skipped_pending_ai:
        report += "（%d 条待 AI 归纳项未写回，请先执行 titles draft）" % skipped_pending_ai
    if replica_sync_ok is False and replica_sync_error:
        report += "（注意：副本同步未完成：%s）" % replica_sync_error
    ret = {
        "ok": True, "via": "sqlite", "plan_id": plan_id, "batch_id": plan_id,
        "summary": counts, "replica_summary": replica_summary, "skipped": skipped,
        "skipped_pending_ai": skipped_pending_ai, "report": report,
    }
    if replica_sync_ok is not None:
        ret["replica_sync_ok"] = replica_sync_ok
        if replica_sync_error:
            ret["replica_sync_error"] = replica_sync_error
    return ret


@_safe
def record_results(plan_id_or_batch_id, results, phase="apply"):
    if not isinstance(results, list) or not results or any(not isinstance(r, dict) or not r.get("sid") for r in results):
        return _err("BAD_JSON", "results 必须是非空 [{sid, ok, ...}] 数组")
    phase = str(phase or "apply")
    if phase not in ("apply", "rollback"):
        return _err("INVALID_PHASE", "phase 只支持 apply 或 rollback")
    plan_id = str(plan_id_or_batch_id)
    with _STATE_LOCK:
        job = _load_job(plan_id)
        policy = job.get("policy") or {}
        by_sid = {it["sid"]: it for it in job.get("items", [])}
        rmap = {}
        for r in results:
            rmap[str(r["sid"])] = r
        recorded = 0
        ignored = 0
        applied_recorded = 0
        cache_updates = []
        ledger_updates = []
        unrestored = []
        external_edits = []
        db_sids = list(rmap.keys())
        cur_rows = {}
        if db_sids and os.path.exists(db_file()):
            rcon = _connect_ro(db_file())
            try:
                for i in range(0, len(db_sids), 400):
                    chunk = db_sids[i:i + 400]
                    marks = ",".join("?" for _ in chunk)
                    for rr in rcon.execute("SELECT id, title, custom_title FROM sessions WHERE id IN (%s)" % marks, chunk).fetchall():
                        cur_rows[rr[0]] = (rr[1], rr[2])
            finally:
                rcon.close()

        expect_status = "queued" if phase == "apply" else "rollback_queued"
        for sid, r in rmap.items():
            it = by_sid.get(sid)
            if not it or it.get("status") != expect_status:
                ignored += 1
                continue
            ok = bool(r.get("ok"))
            if phase == "rollback":
                if ok:
                    ct_pair = cur_rows.get(sid)
                    pre_t = it.get("pre_title") or ""
                    restored_ok = bool(ct_pair and (
                        (it.get("pre_hash") and title_hash(ct_pair[0], ct_pair[1]) == it.get("pre_hash"))
                        or (ct_pair[0] or "") == pre_t))
                    if restored_ok:
                        it["status"] = "rolled_back"
                        it["rollback_mode"] = "mcp_text"
                        it["error_code"] = None
                        it["error_msg"] = None
                        ledger_updates.append((it, "rolled_back"))
                        recorded += 1
                    else:
                        # 未在库内核实已恢复原标题：保留可回滚状态，绝不盲目标 rolled_back
                        it["error_code"] = "ROLLBACK_NOT_CONFIRMED"
                        it["error_msg"] = "未在本地库确认标题已恢复为原标题，保留可回滚状态"
                        ledger_updates.append((it, it.get("status") or "rollback_queued"))
                        unrestored.append(sid)
                        ignored += 1
                else:
                    ignored += 1
                continue

            if ok:
                ct_pair = cur_rows.get(sid)
                planned_title = _clean_draft_title(it.get("draft") or it.get("new_title"))
                pre_t = it.get("pre_title") or ""
                is_plan_applied = bool(ct_pair is not None and planned_title
                                       and _clean_draft_title(ct_pair[0]) == planned_title)
                is_pre_unchanged = bool(ct_pair is not None and (
                    (it.get("pre_hash") and title_hash(ct_pair[0], ct_pair[1]) == it.get("pre_hash"))
                    or (ct_pair[0] or "") == pre_t))
                if is_plan_applied and ct_pair is not None:
                    it["post_title"], it["post_custom_title"] = ct_pair[0], ct_pair[1]
                    it["post_hash"] = title_hash(ct_pair[0], ct_pair[1])
                    it["new_title"] = ct_pair[0]
                    it["status"] = "applied"
                    it["error_code"] = None
                    it["error_msg"] = None
                    it.pop("external_edit", None)
                    ledger_updates.append((it, "applied"))
                    cache_updates.append((sid, ct_pair[0], ct_pair[1]))
                    applied_recorded += 1
                elif ct_pair is None or is_pre_unchanged:
                    # 库内仍是原标题（官方工具未生效）或本地行不存在：绝不伪造 post_hash
                    it["status"] = "failed"
                    it["post_hash"] = None
                    it["error_code"] = str(r.get("code") or "") if r.get("code") not in (None, "", "0") else "NOT_APPLIED"
                    if it["error_code"] == "OFFICIAL_RENAME_FAILED":
                        it["error_code"] = "NOT_APPLIED"
                    it["error_msg"] = "库内标题未变为本批目标标题，判定未生效" if ct_pair is not None else "未在本地库找到该会话行，无法确认已生效"
                    ledger_updates.append((it, "failed"))
                else:
                    # 窗口内用户又手改成了第三标题：标 applied 但 post_hash 置空，回滚绝不冲掉用户手改标题
                    it["post_title"], it["post_custom_title"] = ct_pair[0], ct_pair[1]
                    it["post_hash"] = None
                    it["external_edit"] = True
                    it["status"] = "applied"
                    it["error_code"] = None
                    it["error_msg"] = None
                    ledger_updates.append((it, "applied"))
                    external_edits.append(sid)
                    applied_recorded += 1
            else:
                it["status"] = "failed"
                it["error_code"] = str(r.get("code") or "OFFICIAL_RENAME_FAILED")
                it["error_msg"] = str(r.get("message") or "官方工具改名未成功")
                ledger_updates.append((it, "failed"))
            recorded += 1

        # 批次状态按选中项汇总
        selected = [it for it in job.get("items", []) if it.get("selected")]
        bstatus = job.get("status")
        if recorded > 0:
            if phase == "apply":
                succ = sum(1 for it in selected if it["status"] in ("applied", "unchanged"))
                fail = sum(1 for it in selected if it["status"] == "failed")
                pending_q = sum(1 for it in selected if it["status"] == "queued")
                if fail == 0 and succ > 0 and pending_q == 0:
                    bstatus = "applied"
                elif succ > 0:
                    bstatus = "partial"
                elif fail > 0 and pending_q == 0:
                    bstatus = "failed"
            else:
                rolled = sum(1 for it in selected if it["status"] == "rolled_back")
                rem_open = sum(1 for it in selected if it["status"] in ("applied", "unchanged", "rollback_queued"))
                if rolled > 0 and rem_open == 0:
                    bstatus = "rolled_back"
                elif rolled > 0:
                    bstatus = "partial"
            job["status"] = bstatus
        if phase == "apply" and recorded > 0:
            job["via"] = "mcp"
        _save_job(job)

        with _ledger_rw() as con:
            for it, st in ledger_updates:
                if phase == "rollback":
                    con.execute(
                        "UPDATE title_item SET status=?, error_code=?, error_msg=?, updated_at=? "
                        "WHERE batch_id=? AND sid=? AND role='local_primary' AND status IN ('rollback_queued','rolled_back')",
                        (st, it.get("error_code"), it.get("error_msg"), _now_ms(), plan_id, it["sid"]))
                else:
                    _upsert_ledger_item(con, {
                        "batch_id": plan_id, "sid": it["sid"], "role": "local_primary", "target_uid": "",
                        "transport": it.get("transport") or "local", "pre_title": it.get("pre_title"),
                        "pre_custom_title": it.get("pre_custom_title"), "pre_hash": it.get("pre_hash"),
                        "new_title": it.get("new_title"), "post_title": it.get("post_title"),
                        "post_custom_title": it.get("post_custom_title"), "post_hash": it.get("post_hash"),
                        "status": st, "error_code": it.get("error_code"), "error_msg": it.get("error_msg"),
                    })
            if recorded > 0:
                con.execute("UPDATE title_batch SET status=?, via=?, updated_at=? WHERE id=?",
                            (bstatus, "mcp", _now_ms(), plan_id))

    _invalidate_insights()
    _best_effort_instance_cache(cache_updates)

    replica_summary = job.get("replica_summary")
    replica_sync_ok = None
    replica_sync_error = None
    if phase == "apply" and applied_recorded > 0 and _policy_sync_enabled(policy):
        # 隐式副本同步不绕过客户端运行保护（allow_while_client_running 默认 False），失败如实经 replica_sync_ok/error 返回
        rep = sync_replicas(plan_id, replica_manual=policy.get("replica_manual"), dry_run=False, confirmed=True)
        replica_summary = rep
        replica_sync_ok = bool(isinstance(rep, dict) and rep.get("ok"))
        if not replica_sync_ok:
            replica_sync_error = str(((rep or {}).get("error") or {}).get("message") or (rep or {}).get("report") or "副本同步失败")
        with _STATE_LOCK:
            job2 = _load_job(plan_id)
            job2["replica_summary"] = rep
            job2["replica_sync_done"] = replica_sync_ok
            _save_job(job2)

    report = "已记录 %d 条执行结果，批次状态：%s" % (recorded, bstatus)
    if ignored:
        report += "（忽略 %d 条状态不符或未确认恢复的记账）" % ignored
    if external_edits:
        report += "（其中 %d 条库内标题与本批草稿不同，已保护用户后续手改标题不做回滚覆盖）" % len(external_edits)
    if replica_sync_ok is False and replica_sync_error:
        report += "（注意：副本同步未完成：%s）" % replica_sync_error
    ret = {
        "ok": True, "plan_id": plan_id, "recorded": recorded, "ignored": ignored,
        "unrestored": unrestored, "external_edits": external_edits, "batch_status": bstatus,
        "replica_summary": replica_summary, "report": report,
    }
    if replica_sync_ok is not None:
        ret["replica_sync_ok"] = replica_sync_ok
        if replica_sync_error:
            ret["replica_sync_error"] = replica_sync_error
    return ret


# ---------------------------------------------------------------------------
# 副本同步
# ---------------------------------------------------------------------------
def _plan_replica_changes(job, state, replica_manual, dry_run):
    per_acc = {}
    labels = {b["uid"]: b["label"] for b in state.get("bound_accounts", [])}
    target_uids = list(state.get("target_uids", []))
    for tu in target_uids:
        per_acc[tu] = {"uid": tu, "label": labels.get(tu, "账号 " + tu[:6]), "matched": 0,
                       "will_change": 0, "skip_manual": 0, "skip_unchanged": 0, "skip_ambiguous": 0}

    # 统一 dry-run 与 execute 候选口径：只同步本地已成功应用/原本一致的源项，绝不外推手改覆盖保护项
    src_items = []
    for it in job.get("items", []):
        if it.get("role", "local_primary") != "local_primary" or not it.get("selected"):
            continue
        if it.get("status") not in ("applied", "unchanged") or it.get("external_edit"):
            continue
        new_title = _clean_draft_title(it.get("new_title") or it.get("draft"))
        if not new_title:
            continue
        src_items.append((it, new_title))

    # 单次批量血缘匹配（共用同一个 lineage.db 连接 + 一次 workbuddy.db 预取），替代 S×T 次逐条开库
    ldb = _read_lineage_ro()
    matched_per_item = []
    try:
        batch_map = _match_replicas_for_sources_batch(
            [{"sid": it["sid"], "uid": it.get("uid") or ""} for it, _nt in src_items],
            target_uids, ldb_con=ldb) if src_items else {}
    finally:
        if ldb is not None:
            ldb.close()

    for it, new_title in src_items:
        src_uid = it.get("uid") or ""
        for tu in target_uids:
            if tu == src_uid:
                continue
            mm = batch_map.get((it["sid"], tu)) or {"candidates": [], "ambiguous": False}
            matched_per_item.append((tu, new_title, mm))

    # 只按本次匹配到的副本候选 sid 集合查询历史已同步账本（分片 <=500），不全表扫历史 title_item
    cand_sids = set()
    for _tu, _nt, mm in matched_per_item:
        for cand in mm.get("candidates") or []:
            if cand.get("id"):
                cand_sids.add(str(cand["id"]))
    synced_map = {}
    try:
        lpath = lineage_db()
        if os.path.exists(lpath) and cand_sids:
            lcon = _connect_ro(lpath)
            try:
                if _table_exists(lcon, "title_item"):
                    cand_list = sorted(cand_sids)
                    for i in range(0, len(cand_list), 500):
                        chunk = cand_list[i:i + 500]
                        marks = ",".join("?" for _ in chunk)
                        for r in lcon.execute(
                                "SELECT sid, target_uid, post_hash FROM title_item "
                                "WHERE role='replica_sync' AND status='applied' AND post_hash IS NOT NULL "
                                "AND sid IN (%s) ORDER BY updated_at ASC, rowid ASC" % marks, chunk):
                            if r[0] and r[2]:
                                synced_map[(str(r[0]), str(r[1] or ""))] = str(r[2])
            finally:
                lcon.close()
    except Exception:  # noqa: BLE001
        synced_map = {}

    changes = []
    for tu, new_title, mm in matched_per_item:
        acc = per_acc[tu]
        if mm["ambiguous"]:
            acc["skip_ambiguous"] += 1
            continue
        for cand in mm["candidates"]:
            acc["matched"] += 1
            ct = cand.get("custom_title")
            pre_t = cand.get("title")
            pre_ct = ct
            cur_h = title_hash(pre_t, pre_ct)
            our_prev_sync = synced_map.get((str(cand["id"]), tu)) == cur_h
            if (replica_manual == "keep" and not our_prev_sync and ct and str(ct).strip()
                    and not FORK_DEFAULT_RE.match(str(ct))):
                acc["skip_manual"] += 1
                continue
            if pre_t == new_title and ct == new_title:
                acc["skip_unchanged"] += 1
                continue
            pre_h = cur_h
            acc["will_change"] += 1
            if not dry_run:
                changes.append({
                    "sid": str(cand["id"]), "target_uid": tu, "new_title": new_title,
                    "pre_title": pre_t, "pre_custom_title": pre_ct, "pre_hash": pre_h,
                })
    return [per_acc[u] for u in sorted(per_acc.keys())], changes


@_safe
def sync_replicas(plan_id, replica_manual=None, dry_run=True, confirmed=False, allow_while_client_running=False):
    job = _load_job(plan_id)
    policy = job.get("policy") or {}
    # 硬门槛：仅预置全账号共享策略（id=pol-sync-demo）且勾选 sync_all_accounts 才同步副本
    if not _policy_sync_enabled(policy):
        off_msg = "自动命名整理总开关未开启，当前只改当前账号"
        if _auto_title_master_switch() is None:
            off_msg = "当前策略未开启全部账号同步命名，本次只改当前账号"
        if dry_run:
            return {"ok": True, "ready": False,
                    "reason": off_msg,
                    "per_account": [], "total_will_change": 0,
                    "report": "当前只改当前账号，不同步副本"}
        return _err("SYNC_POLICY_FORBIDDEN", off_msg)

    state = _migration_sync_state_inner(policy=policy)
    if not state.get("enabled"):
        if dry_run:
            return {"ok": True, "ready": False, "reason": state.get("reason") or "未开启同步", "per_account": [],
                    "total_will_change": 0, "report": state.get("reason") or "未开启同步"}
        msg_nc = state.get("reason") or "尚未在对话迁移启用同步范围，不能执行同步"
        d_nc = _err("SYNC_NOT_CONFIGURED", msg_nc)
        d_nc["reason"] = msg_nc
        return d_nc

    rm = replica_manual if replica_manual in ("keep", "overwrite") else (policy.get("replica_manual") or "keep")
    per_account, changes = _plan_replica_changes(job, state, rm, bool(dry_run))
    total_will = sum(a["will_change"] for a in per_account)

    if dry_run:
        return {"ok": True, "ready": True, "per_account": per_account, "total_will_change": total_will,
                "report": "预览到可同步副本改名 %d 条（本次不写任何数据）" % total_will}

    if not confirmed:
        return _err("CONFIRM_REQUIRED", "执行副本同步前需要先确认")
    if _client_running() and not allow_while_client_running:
        return _err("CLIENT_RUNNING_CONFIRM_REQUIRED", "客户端正在运行，直接写本地副本库需先确认")

    applied = 0
    skipped = sum(a["skip_manual"] + a["skip_unchanged"] + a["skip_ambiguous"] for a in per_account)
    cache_updates = []
    applied_items = []
    if changes:
        with _write_lock(timeout=5.0):
            _backup_workbuddy("sync")
            con = _connect_rw(db_file())
            try:
                con.execute("BEGIN IMMEDIATE")
                for ch in changes:
                    row = con.execute(
                        "SELECT title, custom_title, user_id, deleted_at FROM sessions WHERE id=?",
                        (ch["sid"],)).fetchone()
                    if (not row or title_hash(row[0], row[1]) != ch["pre_hash"]
                            or str(row[2] or "") != ch["target_uid"] or not _is_live_deleted_at(row[3])):
                        skipped += 1
                        continue
                    nt = ch["new_title"]
                    cur_w = con.execute(
                        "UPDATE sessions SET title=?, custom_title=? WHERE id=? AND user_id=?",
                        (nt, nt, ch["sid"], ch["target_uid"]))
                    if cur_w.rowcount != 1:
                        skipped += 1
                        continue
                    _apply_cloud_title_meta(con, ch["sid"], 1)
                    applied += 1
                    cache_updates.append((ch["sid"], nt, nt))
                    applied_items.append(dict(ch, post_hash=title_hash(nt, nt)))
                con.execute("COMMIT")
            except Exception as e:  # noqa: BLE001
                try:
                    con.execute("ROLLBACK")
                except Exception:  # noqa: BLE001
                    pass
                return _err("SYNC_WRITE_FAILED", "副本同步写库失败，已回滚：%s" % str(e))
            finally:
                con.close()

    with _ledger_rw() as lcon:
        for ch in applied_items:
            # 若已有 applied 状态的副本记录，保留第一次的 pre_* 以便完整回滚
            old = lcon.execute(
                "SELECT pre_title, pre_custom_title, pre_hash, status FROM title_item "
                "WHERE batch_id=? AND sid=? AND role='replica_sync' AND target_uid=?",
                (plan_id, ch["sid"], ch["target_uid"])).fetchone()
            pre_t, pre_ct, pre_h = ch["pre_title"], ch["pre_custom_title"], ch["pre_hash"]
            if old and old[3] == "applied":
                pre_t, pre_ct, pre_h = old[0], old[1], old[2]
            _upsert_ledger_item(lcon, {
                "batch_id": plan_id, "sid": ch["sid"], "role": "replica_sync", "target_uid": ch["target_uid"],
                "transport": "local", "pre_title": pre_t, "pre_custom_title": pre_ct, "pre_hash": pre_h,
                "new_title": ch["new_title"], "post_title": ch["new_title"], "post_custom_title": ch["new_title"],
                "post_hash": ch["post_hash"], "status": "applied",
            })

    _invalidate_insights()
    _best_effort_instance_cache(cache_updates)

    rep = {"per_account": per_account, "summary": {"applied": applied, "skipped": skipped},
           "total_applied": applied, "at": _now_ms()}
    with _STATE_LOCK:
        job2 = _load_job(plan_id)
        job2["replica_summary"] = rep
        job2["replica_sync_done"] = True
        _save_job(job2)

    return {"ok": True, "ready": True, "per_account": per_account, "summary": {"applied": applied, "skipped": skipped},
            "report": "副本同步完成：已更新 %d 个本地副本，跳过 %d 个" % (applied, skipped)}


# ---------------------------------------------------------------------------
# 历史批次与回滚
# ---------------------------------------------------------------------------
@_safe
def list_batches(limit=30, include_items=False):
    path = lineage_db()
    if not os.path.exists(path):
        return {"ok": True, "batches": []}
    con = _connect_ro(path)
    try:
        if not _table_exists(con, "title_batch") or not _table_exists(con, "title_item"):
            return {"ok": True, "batches": []}
        try:
            lim = max(1, min(200, int(limit)))
        except Exception:  # noqa: BLE001
            lim = 30
        include_items = bool(include_items)
        rows = con.execute(
            "SELECT id, plan_id, pol_name, status, created_at, summary_json FROM title_batch ORDER BY created_at DESC LIMIT ?",
            (lim,)).fetchall()
        batches = []
        for bid, pid, pol_name, status, cat, summary_json in rows:
            items = con.execute(
                "SELECT sid, role, pre_title, pre_custom_title, new_title, post_title, status FROM title_item WHERE batch_id=?",
                (bid,)).fetchall()
            uend_row = con.execute(
                "SELECT MAX(updated_at) FROM title_item WHERE batch_id=?", (bid,)).fetchone()
            uend = (uend_row[0] if uend_row else None) or cat
            local_items = [x for x in items if x[1] == "local_primary"]
            local_applied = sum(1 for x in local_items if x[6] == "applied")
            local_rolled = sum(1 for x in local_items if x[6] == "rolled_back")
            rep_applied = sum(1 for x in items if x[1] == "replica_sync" and x[6] == "applied")
            can_rb = any(x[6] in ("applied", "unchanged") for x in items)
            rolled = bool(items) and any(x[6] == "rolled_back" for x in items) and not can_rb
            done_items = [x for x in items if x[6] in ("applied", "rolled_back")]
            local_done = [x for x in local_items if x[6] in ("applied", "rolled_back")]
            has_applied = len(done_items) > 0
            cnt = local_applied
            if rolled and local_rolled:
                desc = "本机改名 %d 个（已回滚）" % local_rolled
            elif rep_applied > 0:
                desc = "本机改名 %d 个 · 已同步副本 %d 个" % (local_applied, rep_applied)
            else:
                desc = "本机改名 %d 个" % local_applied
            dt = _dt8(cat)
            dt2 = _dt8(uend)
            ttext = dt.strftime("%m-%d %H:%M") if dt else ""
            range_text = ttext
            if dt:
                range_text = dt.strftime("%m-%d %H:%M:%S")
                if dt2 and (uend or 0) - (cat or 0) >= 1000:
                    if dt2.date() == dt.date():
                        range_text += " ~ " + dt2.strftime("%H:%M:%S")
                    else:
                        range_text += " ~ " + dt2.strftime("%m-%d %H:%M:%S")

            def _bi(x):
                old_t = (x[3] or x[2] or "(无标题)")
                new_t = (x[5] or x[4] or old_t)
                return {"sid": x[0], "role": x[1], "old_title": old_t, "new_title": new_t, "status": x[6]}

            all_view = [_bi(x) for x in local_done] + [_bi(x) for x in done_items if x[1] != "local_primary"]
            out_items = all_view if include_items else all_view[:3]
            ex = []
            for x in local_done[:2]:
                old_t = (x[3] or x[2] or "(无标题)")
                new_t = (x[5] or x[4] or old_t)
                ex.append("%s → %s" % (old_t[:18], new_t[:18]))
            batches.append({
                "id": bid, "plan_id": pid or bid, "status": status, "created_at": cat, "updated_at": uend,
                "time_text": ttext, "range_text": range_text,
                "pol_name": pol_name or "命名整理", "count": cnt, "desc": desc,
                "can_rollback": can_rb, "rolled_back": rolled, "has_applied": has_applied, "sample_text": "；".join(ex),
                "local_item_count": len(local_done), "replica_item_count": max(0, len(all_view) - len(local_done)),
                "items": out_items, "items_truncated": (not include_items and len(all_view) > len(out_items)),
            })
    finally:
        con.close()
    return {"ok": True, "batches": batches}


def _find_batch_row(ref):
    path = lineage_db()
    if not os.path.exists(path):
        return None, []
    con = _connect_ro(path)
    try:
        if not _table_exists(con, "title_batch") or not _table_exists(con, "title_item"):
            return None, []
        row = con.execute("SELECT id, plan_id, status FROM title_batch WHERE id=? OR plan_id=?", (ref, ref)).fetchone()
        if not row:
            return None, []
        bid = row[0]
        cols = [r[1] for r in con.execute("PRAGMA table_info(title_item)").fetchall()]
        items = [dict(zip(cols, r)) for r in con.execute("SELECT * FROM title_item WHERE batch_id=?", (bid,)).fetchall()]
        return bid, items
    finally:
        con.close()


@_safe
def rollback_plan(ref, via="prepare-mcp", dry_run=True, confirmed=False, allow_while_client_running=False):
    if via not in ("prepare-mcp", "sqlite"):
        return _err("INVALID_VIA", "回滚方式只支持 sqlite 或 prepare-mcp")
    ref = str(ref)
    bid, items = _find_batch_row(ref)
    if not bid:
        # 允许从 job 文件兜底（账本未建时）
        job = _load_job(ref)
        bid = job["plan_id"]
        items = []
        for ji in job.get("items", []):
            if ji.get("status") in ("applied", "unchanged", "rollback_queued"):
                items.append({
                    "batch_id": bid, "sid": ji["sid"], "role": "local_primary", "target_uid": "",
                    "transport": ji.get("transport"), "pre_title": ji.get("pre_title"),
                    "pre_custom_title": ji.get("pre_custom_title"), "pre_hash": ji.get("pre_hash"),
                    "post_title": ji.get("post_title"), "post_custom_title": ji.get("post_custom_title"),
                    "post_hash": ji.get("post_hash"), "status": ji.get("status"),
                })

    # rollback_queued 但当前库内哈希仍等于 post_hash 的项也可重新发起回滚（MCP 中途取消恢复）
    targets = [it for it in items if it.get("status") in ("applied", "unchanged", "rollback_queued")]
    sids = list(dict.fromkeys(it["sid"] for it in targets))
    wb_rows = _query_wb_by_ids(sids)

    restorable = []
    skipped_mod = []
    for it in targets:
        cur = wb_rows.get(it["sid"])
        if not cur or not _is_live_deleted_at(cur.get("deleted_at")):
            skipped_mod.append({"sid": it["sid"], "reason": "会话已不在本地列表里或已删除，跳过"})
            continue
        cur_hash = title_hash(cur.get("title"), cur.get("custom_title"))
        if not it.get("post_hash") or cur_hash != it.get("post_hash"):
            skipped_mod.append({"sid": it["sid"], "reason": "你后来又改过，已自动跳过"})
            continue
        restorable.append((it, cur))

    if dry_run:
        return {
            "ok": True, "restorable": len(restorable), "skipped_modified": len(skipped_mod),
            "items": [{"sid": it["sid"], "title": it.get("pre_title") or "", "role": it.get("role"),
                       "reason": "可以恢复成改名前的样子"} for it, _cur in restorable],
            "skipped": skipped_mod,
            "report": "可恢复 %d 条，后续又被手改而跳过 %d 条" % (len(restorable), len(skipped_mod)),
        }

    if not confirmed:
        return _err("CONFIRM_REQUIRED", "执行回滚前需要先确认（confirmed=True）")

    if via == "prepare-mcp":
        cur_uid = _current_uid()
        mcp_calls = []
        skipped = list(skipped_mod)
        queued_keys = []
        for it, cur in restorable:
            ct = cur.get("conversation_origin") or ""
            if ct in UNSUPPORTED_ORIGINS:
                skipped.append({"sid": it["sid"], "reason": "这类小助手对话要去软件里手动改"})
                continue
            if cur_uid and str(cur.get("user_id") or "") != cur_uid:
                skipped.append({"sid": it["sid"], "reason": "非当前登录账号的本地副本，在线工具改不到；请用离线精确恢复（via=sqlite）"})
                continue
            old_disp = _clean_draft_title(it.get("pre_custom_title") or it.get("pre_title") or "")
            if not old_disp:
                skipped.append({"sid": it["sid"], "reason": "原标题为空无法安全回滚"})
                continue
            mcp_calls.append({"conversationId": it["sid"], "title": old_disp[:200]})
            queued_keys.append((it["sid"], it.get("role") or "local_primary", it.get("target_uid") or ""))
        if queued_keys:
            queued_local_sids = {k[0] for k in queued_keys if k[1] == "local_primary"}
            with _ledger_rw() as con:
                for sid, role, tu in queued_keys:
                    con.execute(
                        "UPDATE title_item SET status='rollback_queued', updated_at=? WHERE batch_id=? AND sid=? AND role=? AND target_uid=?",
                        (_now_ms(), bid, sid, role, tu))
            try:
                job_rb = _load_job(bid)
                for ji in job_rb.get("items", []):
                    if ji.get("sid") in queued_local_sids and ji.get("status") in ("applied", "unchanged"):
                        ji["status"] = "rollback_queued"
                _save_job(job_rb)
            except Exception:  # noqa: BLE001
                pass
        return {
            "ok": True, "via": "mcp", "mcp_calls": mcp_calls, "skipped": skipped,
            "rollback_note": "在线用官方工具回滚只恢复标题文字，custom_title 仍为锁定状态；若要精确还原为无 custom_title 状态，请关闭客户端后选择离线精确还原",
            "report": "已生成 %d 条官方回滚参数（跳过 %d 条）" % (len(mcp_calls), len(skipped)),
        }

    if _client_running() and not allow_while_client_running:
        return _err("CLIENT_RUNNING_CONFIRM_REQUIRED", "客户端正在运行，离线精确恢复需先确认允许")

    cur_uid = _current_uid()
    restored = 0
    skipped_extra = 0
    restored_sids = []
    cache_updates = []
    if restorable:
        with _write_lock(timeout=5.0):
            _backup_workbuddy("rollback")
            con = _connect_rw(db_file())
            try:
                con.execute("BEGIN IMMEDIATE")
                for it, _old_cur in restorable:
                    row = con.execute(
                        "SELECT title, custom_title, user_id, deleted_at FROM sessions WHERE id=?",
                        (it["sid"],)).fetchone()
                    if (not row or not it.get("post_hash") or title_hash(row[0], row[1]) != it.get("post_hash")
                            or not _is_live_deleted_at(row[3])):
                        skipped_extra += 1
                        continue
                    if cur_uid and str(row[2] or "") != cur_uid:
                        skipped_extra += 1
                        continue
                    pt = it.get("pre_title") or ""
                    pct = it.get("pre_custom_title")  # 保留 None → SQL NULL
                    if cur_uid:
                        cur_w = con.execute(
                            "UPDATE sessions SET title=?, custom_title=? WHERE id=? AND user_id=?",
                            (pt, pct, it["sid"], cur_uid))
                    else:
                        cur_w = con.execute(
                            "UPDATE sessions SET title=?, custom_title=? WHERE id=?", (pt, pct, it["sid"]))
                    if cur_w.rowcount != 1:
                        skipped_extra += 1
                        continue
                    _apply_cloud_title_meta(con, it["sid"], 1)
                    restored += 1
                    restored_sids.append(it["sid"])
                    cache_updates.append((it["sid"], pt, pct))
                con.execute("COMMIT")
            except Exception as e:  # noqa: BLE001
                try:
                    con.execute("ROLLBACK")
                except Exception:  # noqa: BLE001
                    pass
                return _err("ROLLBACK_FAILED", "离线回滚写库失败，已回滚事务：%s" % str(e))
            finally:
                con.close()

    restored_set = set(restored_sids)
    with _ledger_rw() as lcon:
        for it, _c in restorable:
            if it["sid"] in restored_set:
                lcon.execute(
                    "UPDATE title_item SET status='rolled_back', updated_at=? WHERE batch_id=? AND sid=? AND role=? AND target_uid=?",
                    (_now_ms(), bid, it["sid"], it.get("role") or "local_primary", it.get("target_uid") or ""))
        rem = lcon.execute(
            "SELECT COUNT(*) FROM title_item WHERE batch_id=? AND status IN ('applied','unchanged','rollback_queued')",
            (bid,)).fetchone()[0]
        old_row = lcon.execute("SELECT status FROM title_batch WHERE id=?", (bid,)).fetchone()
        old_bst = old_row[0] if old_row else "partial"
        new_bstatus = "rolled_back" if rem == 0 else ("partial" if restored > 0 else (old_bst or "partial"))
        lcon.execute("UPDATE title_batch SET status=?, updated_at=? WHERE id=?", (new_bstatus, _now_ms(), bid))

    try:
        job = _load_job(bid)
        for ji in job.get("items", []):
            if ji["sid"] in restored_set and ji.get("status") in ("applied", "unchanged", "rollback_queued"):
                ji["status"] = "rolled_back"
        if restored_set:
            job["status"] = new_bstatus
        _save_job(job)
    except Exception:  # noqa: BLE001
        pass

    _invalidate_insights()
    _best_effort_instance_cache(cache_updates)
    skipped_total = len(skipped_mod) + skipped_extra
    return {"ok": True, "via": "sqlite", "summary": {"restored": restored, "skipped": skipped_total},
            "report": "已精确恢复 %d 条会话标题（其中 %d 条恢复为无自定义锁定名的原始状态），跳过 %d 条" %
                      (restored, restored, skipped_total)}


# ---------------------------------------------------------------------------
# Web 后台自动执行与窗口聚焦
# ---------------------------------------------------------------------------
def update_web_run(plan_id, web_run):
    try:
        with _STATE_LOCK:
            job = _load_job(plan_id)
            wr = job.get("web_run") or {}
            if isinstance(web_run, dict):
                wr.update(web_run)
            job["web_run"] = {
                "state": wr.get("state", "idle"), "stage": wr.get("stage", ""),
                "done": int(wr.get("done", 0) or 0), "total": int(wr.get("total", 0) or 0),
                "message": wr.get("message", ""),
            }
            _save_job(job)
    except Exception:  # noqa: BLE001
        pass


_RETRYABLE_SUMMARY_CODES = frozenset((
    "SUMMARY_TIMEOUT", "SUMMARY_UPSTREAM_BUSY", "SUMMARY_NETWORK", "SUMMARY_PARSE_FAILED",
))


def _is_retryable_batch_err(info):
    """只对明确的超时/上游繁忙/网络/解析失败错误码与明确 HTTP 5xx 词边界重试，绝不裸匹配 '500' 子串。"""
    if info is None:
        return False
    code_val = None
    msg_parts = []
    if isinstance(info, dict):
        code_val = info.get("code")
        err_sub = info.get("error")
        if isinstance(err_sub, dict):
            if code_val is None:
                code_val = err_sub.get("code")
            if err_sub.get("message"):
                msg_parts.append(str(err_sub.get("message")))
        if info.get("message"):
            msg_parts.append(str(info.get("message")))
        if not msg_parts and not code_val:
            msg_parts.append(json.dumps(info, ensure_ascii=False)[:600])
    else:
        msg_parts.append(str(info))

    code_str = str(code_val).strip().upper() if code_val is not None else ""
    if code_str in _RETRYABLE_SUMMARY_CODES:
        return True
    if isinstance(code_val, int) and code_val in (429, 500, 502, 503, 504):
        return True
    s = " ".join(msg_parts)
    if re.search(r"\b(SUMMARY_TIMEOUT|SUMMARY_UPSTREAM_BUSY|SUMMARY_NETWORK|SUMMARY_PARSE_FAILED)\b", s, re.I):
        return True
    if re.search(r"\bHTTP\s*5\d\d\b", s, re.I):
        return True
    if re.search(r"\b(?:429|50[0234])\s+(?:too many|internal|bad gateway|service unavailable|gateway timeout|overloaded)", s, re.I):
        return True
    return bool(re.search(r"timed out|timeout|超时|overloaded|temporar(?:y|ily)", s, re.I))


@_safe
def web_auto_run(plan_id):
    job = _load_job(plan_id)
    policy = job.get("policy") or {}
    total_sel = sum(1 for it in job.get("items", []) if it.get("selected"))

    has_user_req = any(it.get("selected") and it.get("user_requirement") for it in job.get("items", []))
    if policy.get("rule_only") and not has_user_req:
        update_web_run(plan_id, {"state": "running", "stage": "按规则写回", "done": 0, "total": total_sel,
                                 "message": "纯规则模式，直接拼好标题准备写回"})
        res = apply_plan(plan_id, via="sqlite", confirmed=True, allow_while_client_running=True)
        if res.get("ok"):
            s0 = res.get("summary") or {}
            applied0 = (s0.get("applied") or 0) + (s0.get("unchanged") or 0)
            ok_all0 = applied0 > 0 and not s0.get("failed") and not s0.get("skipped")
            update_web_run(plan_id, {"state": "done" if ok_all0 else ("partial" if applied0 > 0 else "error"),
                                     "stage": "已完成" if ok_all0 else ("部分完成" if applied0 > 0 else "写回失败"),
                                     "done": applied0, "total": total_sel,
                                     "message": res.get("report", "已完成")})
        else:
            update_web_run(plan_id, {"state": "error", "stage": "写回失败", "done": 0, "total": total_sel,
                                     "message": res.get("report", "写回失败")})
        return res

    need_items = [it for it in job.get("items", [])
                  if it.get("selected") and it.get("needs_ai") and it.get("status") in ("pending_ai", "prepared")]
    total_need = len(need_items)
    em = effective_models(policy) if total_need > 0 else {"chain": []}
    chain = em.get("chain") or []
    update_web_run(plan_id, {"state": "running", "stage": "准备归纳" if total_need > 0 else "按原文写回手改/已定稿标题",
                             "done": 0, "total": total_sel or total_need,
                             "message": ("共 %d 条需要 AI 起主题短语" % total_need) if total_need > 0
                                        else "所有勾选标题均已定稿或为手动输入，无需 AI 归纳，直接写回"})

    if total_need > 0 and not chain:
        msg = "没有可用的免费/低成本模型，请调整模型勾选或改用「复制给 AI」"
        update_web_run(plan_id, {"state": "error", "stage": "无可用模型", "done": 0, "total": total_sel or total_need, "message": msg})
        return _err("AUTO_MODEL_UNAVAILABLE", msg)

    run_fn = _HOOKS.get("run_summary_batch")
    if total_need > 0 and not callable(run_fn):
        msg = "当前后端未提供模型归纳通道，请改用「复制给 AI」让会话里的 AI 帮你起名"
        update_web_run(plan_id, {"state": "error", "stage": "归纳失败", "done": 0, "total": total_sel or total_need, "message": msg})
        return _err("AUTO_SUMMARY_UNAVAILABLE", msg)

    done = 0
    drafted_need = 0
    working_idx = 0  # 已验证可用的模型索引，下一批直接从可用模型开始，避免每批白付首选超时
    undrafted_sids = []
    for i in range(0, total_need, 20):
        batch = need_items[i:i + 20]
        samples = [{"sid": it["sid"], "sample_text": (job.get("samples") or {}).get(it["sid"], ""),
                    "style": policy.get("style") or "clean",
                    "user_requirement": it.get("user_requirement") or ""} for it in batch]
        update_web_run(plan_id, {"state": "running", "stage": "AI 归纳主题", "done": done, "total": total_sel or total_need,
                                 "message": "正在让便宜模型读对话起短语（%d/%d）" % (done, total_need)})
        start_idx = working_idx if working_idx < len(chain) else 0
        cur_idx = start_idx
        model_id = chain[start_idx]["id"]
        last_res = None
        for attempt in (0, 1):
            try:
                r = run_fn(samples, model_id)
            except Exception as e:  # noqa: BLE001
                r = {"ok": False, "error": {"code": "SUMMARY_EXCEPTION", "message": str(e)}}
            last_res = r if isinstance(r, dict) else {"ok": False, "error": {"message": str(r)}}
            if last_res.get("ok") and isinstance(last_res.get("summaries"), list):
                break
            # 仅超时/上游繁忙/网络/解析失败类最多重试 1 次，退避 1.5s 后切换备选模型
            if attempt == 0 and _is_retryable_batch_err(last_res.get("error") or last_res):
                time.sleep(1.5)
                cur_idx = ((start_idx + 1) % len(chain)) if len(chain) > 1 else start_idx
                model_id = chain[cur_idx]["id"]
                continue
            break

        if not (last_res and last_res.get("ok") and isinstance(last_res.get("summaries"), list)):
            eobj = (last_res or {}).get("error") or {}
            reason = eobj.get("message") or str(eobj) or "模型归纳失败"
            msg = "第 %d~%d 条归纳失败：%s（已完成的 %d 条草稿已保留，可重试或改用「复制给 AI」）" % (
                i + 1, i + len(batch), reason, done)
            update_web_run(plan_id, {"state": "error", "stage": "归纳失败", "done": done, "total": total_sel or total_need, "message": msg})
            return {"ok": False, "report": msg, "error": {"code": "AUTO_SUMMARY_FAILED", "message": msg}}
        working_idx = cur_idx

        smap = {}
        for s in last_res["summaries"]:
            if isinstance(s, dict) and s.get("sid") and str(s.get("summary") or "").strip():
                smap[str(s["sid"])] = str(s["summary"]).strip()
        drafts = []
        for it in batch:
            if it["sid"] in smap:
                if it.get("user_requirement"):
                    drafts.append({"sid": it["sid"], "title": smap[it["sid"]]})
                else:
                    drafts.append({"sid": it["sid"], "summary": smap[it["sid"]]})
            else:
                # 绝不拿需求原文或占位规则草稿冒充 AI 主题：保持 pending_ai 让 apply_plan 自动跳过
                undrafted_sids.append(it["sid"])
        if drafts:
            dr = draft_plan(plan_id, drafts)
            if not dr.get("ok"):
                msg = "草稿写回失败：%s" % dr.get("report", "未知错误")
                update_web_run(plan_id, {"state": "error", "stage": "草稿保存失败", "done": done, "total": total_sel or total_need, "message": msg})
                return {"ok": False, "report": msg}
        done += len(drafts)
        drafted_need += len(drafts)
        update_web_run(plan_id, {"state": "running", "stage": "AI 归纳主题", "done": done, "total": total_sel or total_need,
                                 "message": "已拼好 %d/%d 条完整标题" % (done, total_need)})

    if total_need > 0 and drafted_need == 0:
        msg = "本轮 AI 未返回任何有效主题摘要，已保留全部原标题未写回；可稍后重试或改用「复制给 AI」"
        update_web_run(plan_id, {"state": "error", "stage": "归纳失败", "done": 0, "total": total_sel, "message": msg})
        return {"ok": False, "error": {"code": "AUTO_SUMMARY_FAILED", "message": msg}, "report": msg,
                "undrafted_count": len(undrafted_sids)}

    update_web_run(plan_id, {"state": "running", "stage": "正在写回标题", "done": done, "total": total_sel or done,
                             "message": ("主题就绪项正在写回本地会话" if total_need > 0 else "正在把手动输入的标题原样写回本地")})
    res = apply_plan(plan_id, via="sqlite", confirmed=True, allow_while_client_running=True)
    if res.get("ok"):
        summary = res.get("summary") or {}
        applied_n = (summary.get("applied") or 0) + (summary.get("unchanged") or 0)
        undrafted_count = len(undrafted_sids)
        fail_or_skip = (summary.get("failed") or 0) + (summary.get("skipped") or 0)
        if applied_n == 0:
            msg = res.get("report") or "本次没有成功写入任何标题"
            update_web_run(plan_id, {"state": "error", "stage": "写回失败", "done": 0, "total": total_sel, "message": msg})
            res["ok"] = False
            res["error"] = {"code": "AUTO_APPLY_NO_EFFECT", "message": msg}
            res["report"] = msg
            res["partial"] = False
        elif undrafted_count > 0 or fail_or_skip > 0:
            if undrafted_count > 0:
                msg = ("已写回 %d 条，%d 条因模型未返回有效主题保留原标题未写，可重试或改用「复制给 AI」"
                       % (applied_n, undrafted_count))
            else:
                msg = "已写回 %d 条，另有 %d 条因守卫跳过/失败未写入，可核对后重试" % (applied_n, fail_or_skip)
            update_web_run(plan_id, {"state": "partial", "stage": "部分完成", "done": applied_n,
                                     "total": total_sel or applied_n, "message": msg})
            res["partial"] = True
            res["report"] = msg
        else:
            msg = res.get("report", "整理完成")
            update_web_run(plan_id, {"state": "done", "stage": "已完成", "done": applied_n,
                                     "total": total_sel or applied_n, "message": msg})
            res["report"] = msg + "（Web 后台自动归纳并写回完成）"
            res["partial"] = False
        res["undrafted_count"] = undrafted_count
    else:
        # 写回失败（含 CURRENT_UID_REQUIRED 等）：如实报告已完成归纳数，不假报 done
        fail_done = (res.get("summary") or {}).get("applied", 0) if isinstance(res.get("summary"), dict) else 0
        update_web_run(plan_id, {"state": "error", "stage": "写回失败", "done": fail_done, "total": total_sel,
                                 "message": res.get("report", "写回失败")})
    return res


@_safe
def focus_workbuddy_window():
    if os.name != "nt":
        return {"ok": True, "focused": False, "report": "当前不是 Windows 系统，无需聚焦窗口"}
    try:
        import ctypes
        from ctypes import wintypes

        wb_pids = _workbuddy_pids()
        if not wb_pids:
            return {"ok": True, "focused": False, "report": "WorkBuddy 客户端当前没有在运行"}

        user32 = ctypes.WinDLL("user32", use_last_error=True)
        WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wintypes.HWND, wintypes.LPARAM)
        found = []

        def cb(hwnd, lparam):
            try:
                if user32.IsWindowVisible(hwnd):
                    pid = wintypes.DWORD()
                    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
                    if int(pid.value) in wb_pids:
                        found.append(hwnd)
            except Exception:  # noqa: BLE001
                pass
            return True

        user32.EnumWindows(WNDENUMPROC(cb), 0)
        if not found:
            return {"ok": True, "focused": False, "report": "找到了客户端进程但没找到可见主窗口，请手动点开任务栏图标"}
        hwnd = found[0]
        user32.ShowWindow(hwnd, 9)
        user32.SetForegroundWindow(hwnd)
        return {"ok": True, "focused": True, "report": "已把 WorkBuddy 主窗口切到前台"}
    except Exception as e:  # noqa: BLE001
        return {"ok": True, "focused": False, "report": "切换窗口没成功：%s" % str(e)}
