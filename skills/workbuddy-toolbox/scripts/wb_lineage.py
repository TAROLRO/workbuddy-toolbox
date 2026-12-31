#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""WorkBuddy 工具箱 v1.4.0 对话血缘与迁移核心引擎（仅标准库）。

设计约定与边界解释（遵循：数据零丢失、幂等、不静默覆盖、空选不迁移）：
1. 所有路径函数每次调用动态读取环境变量；测试可在导入前将环境变量指向临时目录。
2. 跨进程互斥锁 ``_MigrationLock`` 不可重入；本模块内任何持锁函数不再调用会获取同一锁的公开函数。
   直接改 ``workbuddy.db`` 的操作在 ``BEGIN IMMEDIATE`` 事务内完成；记忆/连接器/云端映射等钩子放在
   事务 COMMIT 之后（仍在锁内）执行，钩子失败只记 warning，不回滚已提交的主数据。
3. 规范化指纹遮蔽家族全部已知 sid（family_alias、instance、lineage_event 以及显式附加的 src/dst sid），
   并跳过空行与 ``toolbox-origin`` 标记行。副本与源共享 logical_id 与同一遮蔽集，因此副本哈希相等。
4. 文件回收一律 ``shutil.move`` 到 ``data_dir()/recycle/...``，绝不硬删用户会话文件。
5. ``instance.recycled_at`` 非空且对应 DB 会话已软删时，reconcile 不将其复活为活跃实例；
   reconcile 对已有 instance 只做增量 UPDATE，保留 is_clone/origin_kind/content_hash/recycled_at。
"""

import collections
import contextlib
import ctypes
from ctypes import wintypes
import datetime
import glob
import hashlib
import itertools
import json
import os
import re
import shutil
import sqlite3
import sys
import tempfile
import threading
import time
import uuid

# ---------------------------------------------------------------------------
# 常量与钩子
# ---------------------------------------------------------------------------

UUID_NAMESPACE = uuid.UUID("7d5c1f2e-6b8a-4f3c-9d2e-1a4b5c6d7e8f")
LOCK_NAME = "Local\\WorkBuddyToolboxMigration"
LIVE_SQL = "(deleted_at IS NULL OR deleted_at IN ('-1', -1, ''))"
SPACE_LIVE_SQL = LIVE_SQL
DEFAULT_EXTRAS = {
    "spaces": True,
    "memory": False,
    "connectors": True,
    "automations": False,
    "cloud_mapping": False,
}
BUSY_STATUSES = ("working", "running", "pending", "in_progress", "error")
_BUSY_STATUS_LOWER = {s.lower() for s in BUSY_STATUSES}
CONFIDENCE_LABELS = {
    "observed": "实时观测",
    "manifest": "清单回溯",
    "inferred": "指纹推测",
    "unknown": "来源未知",
}
STATE_LABELS = {
    "Identical": "内容完全一致",
    "FastForward": "可快进（右侧领先）",
    "Ahead": "当前领先（左侧领先）",
    "Diverge": "双向分叉",
    "Unknown": "无法判定",
}
EVENT_LABELS = {
    "move": "移动归属",
    "copy": "复制副本",
    "rollback": "回滚恢复",
    "fast_forward": "快进同步",
    "external_move": "外部归属变更",
    "link": "合并同源家族",
}
ITEM_ACTION_LABELS = {
    "revert_move": "撤回归属",
    "clone_to_source": "另存恢复副本到原账号",
    "recycle_clone": "移入回收区（可恢复）",
    "keep_changed": "复制后有新对话，保留不动",
    "skip_moved_on": "已不在目标账号，跳过不强拽",
    "noop": "无需处理",
    "restore_fast_forward": "从备份恢复快进前内容",
    "skip_changed": "快进后又有改动，跳过",
}

_HOOKS = {}
_SCHEMA_READY = set()
_SCHEMA_LOCK = threading.Lock()
_SCAN_LOCK = threading.Lock()
_SCAN_THREAD = None
_SCAN_ACTIVE = False
_JSONL_CACHE = {"time": 0.0, "root": None, "map": {}}


def configure(hooks):
    """注入 wb_toolbox 钩子；幂等，可重复调用覆盖引用。"""
    global _HOOKS
    _HOOKS = dict(hooks or {})
    return True


def _hooks():
    return _HOOKS


def _tool_error_class():
    cls = _HOOKS.get("ToolError")
    if isinstance(cls, type) and issubclass(cls, Exception):
        return cls
    return None


class _FallbackToolError(Exception):
    def __init__(self, code, message):
        self.code = code
        self.message = message
        super().__init__(message)

    def to_dict(self):
        return {"ok": False, "error": {"code": self.code, "message": self.message}}


def _raise(code, message):
    cls = _tool_error_class() or _FallbackToolError
    raise cls(code, message)


def _is_tool_error(exc):
    cls = _tool_error_class()
    return isinstance(exc, _FallbackToolError) or (cls is not None and isinstance(exc, cls))


# ---------------------------------------------------------------------------
# 路径与通用工具
# ---------------------------------------------------------------------------

def workbuddy_root():
    return os.environ.get("WORKBUDDY_CONFIG_DIR") or os.path.join(os.path.expanduser("~"), ".workbuddy")


def data_dir():
    return os.environ.get("WORKBUDDY_TOOLBOX_DIR") or os.path.join(workbuddy_root(), "toolbox")


def db_file():
    return os.environ.get("WORKBUDDY_TOOLBOX_DB") or os.path.join(workbuddy_root(), "workbuddy.db")


def projects_dir():
    return os.environ.get("WORKBUDDY_TOOLBOX_PROJECTS") or os.path.join(workbuddy_root(), "projects")


def backups_dir():
    return os.path.join(data_dir(), "backups")


def lineage_db_path():
    return os.environ.get("WORKBUDDY_LINEAGE_DB") or os.path.join(data_dir(), "lineage.db")


def _win_lp(p):
    """Windows 长路径（\\?\\）前缀包装。

    仅在真实文件系统 IO 调用点传入（open/stat/listdir/copytree/rmtree/rename/remove 等）；
    返回的路径不要写回 DB、JSON manifest 或日志。兼容 str / Path / os.DirEntry（用 os.fspath）。
    """
    if not p:
        return p
    s = os.fspath(p)
    if os.name != "nt":
        return s
    s = os.path.abspath(s).replace("/", "\\")
    if s.startswith("\\\\?\\"):
        return s
    if s.startswith("\\\\"):
        return "\\\\?\\UNC\\" + s.lstrip("\\")
    return "\\\\?\\" + s


def ensure_dir(path):
    if path:
        os.makedirs(_win_lp(path), exist_ok=True)
    return path


def now_iso():
    return datetime.datetime.now().astimezone().isoformat(timespec="seconds")


def now_ms():
    return int(time.time() * 1000)


def fmt_ms(ms):
    try:
        v = float(ms)
        if v <= 0:
            return ""
        return datetime.datetime.fromtimestamp(v / 1000.0).strftime("%Y-%m-%d %H:%M")
    except Exception:
        return ""


def _iso_to_ts(value):
    if value is None:
        return 0.0
    if isinstance(value, (int, float)):
        return float(value) / 1000.0 if value > 1e11 else float(value)
    try:
        return datetime.datetime.fromisoformat(str(value)).timestamp()
    except Exception:
        return 0.0


def _stamp():
    n = datetime.datetime.now()
    return "%s-%03d-%s" % (n.strftime("%Y%m%d-%H%M%S"), n.microsecond // 1000, uuid.uuid4().hex[:4])


def _new_op_id():
    return "op-" + _stamp()


def _write_json_atomic(path, obj):
    ensure_dir(os.path.dirname(path) or ".")
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path) or ".", prefix=".wbt-json-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=2)
            f.write("\n")
            f.flush()
            try:
                os.fsync(f.fileno())
            except OSError:
                pass
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def _read_json(path, default=None):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def _loads(text, default=None):
    if isinstance(text, (dict, list)):
        return text
    if not text:
        return default if default is not None else {}
    try:
        return json.loads(text)
    except Exception:
        return default if default is not None else {}


def _j(text_or_obj):
    return json.dumps(text_or_obj, ensure_ascii=False, separators=(",", ":"))


def _uniq(seq):
    return list(dict.fromkeys([x for x in seq if x is not None and x != ""]))


def _batched(seq, n=500):
    """把序列按每批不超过 n 个元素切片迭代（用于 SQL IN 分片，兼容低 SQLITE_MAX_VARIABLE_NUMBER）。"""
    items = list(seq or [])
    step = max(1, int(n))
    for i in range(0, len(items), step):
        yield items[i:i + step]


def _row_dict(cur, row):
    if row is None:
        return None
    if isinstance(row, sqlite3.Row):
        return dict(row)
    return {d[0]: row[i] for i, d in enumerate(cur.description or [])}


def _display_title(row):
    if not row:
        return "(无标题)"
    return row.get("custom_title") or row.get("title") or "(无标题)"


def _sqlite_ro_uri(path):
    """生成 RFC 3986 安全的 SQLite 只读 URI（完整转义 %/?/# 与非 ASCII 路径字符）。"""
    from urllib.parse import quote
    p = os.path.abspath(str(path)).replace("\\", "/")
    return "file:" + quote(p, safe="/:") + "?mode=ro"


def _open_workbuddy_ro():
    path = db_file()
    uri = _sqlite_ro_uri(path)
    con = sqlite3.connect(uri, uri=True, timeout=5)
    con.execute("PRAGMA busy_timeout=5000")
    return con


def _open_workbuddy_rw(timeout=15):
    # 保持 sqlite3 默认 foreign_keys=OFF，避免 WorkBuddy 内部触发器/外键副作用。
    con = sqlite3.connect(db_file(), timeout=timeout, isolation_level=None)
    con.execute("PRAGMA busy_timeout=%d" % int(timeout * 1000))
    return con


def _tables(con):
    return {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}


def _cols(con, table):
    try:
        return [r[1] for r in con.execute("PRAGMA table_info(%s)" % table).fetchall()]
    except sqlite3.Error:
        return []


# ---------------------------------------------------------------------------
# 跨进程互斥锁
# ---------------------------------------------------------------------------

class _MigrationLock:
    """Windows 命名互斥体；非 Windows 使用 flock。不可重入。"""

    def __init__(self, timeout_ms=15000):
        self.timeout_ms = int(timeout_ms)
        self._handle = None
        self._fd = None
        self._owned = False

    def __enter__(self):
        if sys.platform.startswith("win") or os.name == "nt":
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.CreateMutexW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR]
            kernel32.CreateMutexW.restype = wintypes.HANDLE
            kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
            kernel32.WaitForSingleObject.restype = wintypes.DWORD
            kernel32.ReleaseMutex.argtypes = [wintypes.HANDLE]
            kernel32.ReleaseMutex.restype = wintypes.BOOL
            kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
            kernel32.CloseHandle.restype = wintypes.BOOL
            self._kernel32 = kernel32
            h = kernel32.CreateMutexW(None, False, LOCK_NAME)
            if not h:
                _raise("LOCK_ERROR", "创建迁移互斥锁失败")
            self._handle = h
            rc = kernel32.WaitForSingleObject(wintypes.HANDLE(h), wintypes.DWORD(max(0, self.timeout_ms)))
            if rc not in (0, 0x80):
                try:
                    kernel32.CloseHandle(wintypes.HANDLE(h))
                except Exception:
                    pass
                self._handle = None
                if rc == 0x102:
                    _raise("LOCK_TIMEOUT", "等待迁移写锁超时，其他迁移或回滚任务正在执行，请稍后重试")
                _raise("LOCK_ERROR", "获取迁移互斥锁失败（返回码 0x%x）" % int(rc))
            self._owned = True
            return self
        else:
            import fcntl
            lock_dir = ensure_dir(os.path.join(data_dir(), "locks"))
            fd = os.open(os.path.join(lock_dir, "migration.lock"), os.O_CREAT | os.O_RDWR, 0o600)
            self._fd = fd
            deadline = time.time() + self.timeout_ms / 1000.0
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    self._owned = True
                    return self
                except OSError:
                    if time.time() >= deadline:
                        os.close(fd)
                        self._fd = None
                        _raise("LOCK_TIMEOUT", "等待迁移写锁超时，其他迁移任务正在执行")
                    time.sleep(0.05)

    def __exit__(self, exc_type, exc, tb):
        try:
            if self._owned:
                if self._handle is not None and hasattr(self, "_kernel32"):
                    try:
                        self._kernel32.ReleaseMutex(wintypes.HANDLE(self._handle))
                    except Exception:
                        pass
                elif self._fd is not None:
                    try:
                        import fcntl
                        fcntl.flock(self._fd, fcntl.LOCK_UN)
                    except Exception:
                        pass
        finally:
            if self._handle is not None and hasattr(self, "_kernel32"):
                try:
                    self._kernel32.CloseHandle(wintypes.HANDLE(self._handle))
                except Exception:
                    pass
            self._handle = None
            if self._fd is not None:
                try:
                    os.close(self._fd)
                except OSError:
                    pass
            self._fd = None
            self._owned = False


# ---------------------------------------------------------------------------
# lineage.db Schema 与连接
# ---------------------------------------------------------------------------

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS logical_session (
    logical_id TEXT PRIMARY KEY,
    code TEXT,
    title TEXT,
    origin_confidence TEXT DEFAULT 'unknown',
    origin_label TEXT DEFAULT '',
    created_at TEXT,
    updated_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_logical_code ON logical_session(code);
CREATE TABLE IF NOT EXISTS family_alias (
    sid TEXT PRIMARY KEY,
    logical_id TEXT,
    updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_alias_logical ON family_alias(logical_id);
CREATE TABLE IF NOT EXISTS instance (
    sid TEXT PRIMARY KEY,
    logical_id TEXT,
    last_uid TEXT,
    title TEXT,
    custom_title TEXT,
    space_id TEXT,
    cwd TEXT,
    transport TEXT DEFAULT 'local',
    updated_at INTEGER,
    content_hash TEXT,
    seq_json TEXT,
    file_mtime REAL,
    file_size INTEGER,
    messages INTEGER DEFAULT 0,
    fp_mask_hash TEXT,
    is_clone INTEGER DEFAULT 0,
    cloned_from_sid TEXT,
    origin_kind TEXT DEFAULT 'existing',
    exclude_usage INTEGER DEFAULT 1,
    recycled_at TEXT,
    first_preview TEXT DEFAULT '',
    updated_at_iso TEXT
);
CREATE INDEX IF NOT EXISTS idx_instance_logical ON instance(logical_id);
CREATE TABLE IF NOT EXISTS lineage_event (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_key TEXT UNIQUE,
    logical_id TEXT,
    at TEXT,
    type TEXT,
    from_uid TEXT,
    from_label TEXT,
    to_uid TEXT,
    to_label TEXT,
    sid TEXT,
    src_sid TEXT,
    dst_sid TEXT,
    confidence TEXT DEFAULT 'observed',
    ref TEXT,
    op_id TEXT,
    description TEXT
);
CREATE INDEX IF NOT EXISTS idx_event_logical ON lineage_event(logical_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_event_sid ON lineage_event(sid);
CREATE TABLE IF NOT EXISTS op_batch (
    id TEXT,
    op_id TEXT UNIQUE,
    kind TEXT DEFAULT 'migrate',
    mode TEXT DEFAULT 'move',
    status TEXT DEFAULT 'prepared',
    from_uid TEXT,
    to_uid TEXT,
    from_label TEXT,
    to_label TEXT,
    to_name TEXT,
    idempotency_key TEXT,
    created_at TEXT,
    committed_at TEXT,
    rolled_back_at TEXT,
    status_label TEXT DEFAULT '',
    summary_json TEXT DEFAULT '{}',
    manifest_path TEXT,
    db_backup TEXT,
    switch_op_id TEXT,
    warnings_json TEXT DEFAULT '[]',
    expected_json TEXT DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_batch_idem ON op_batch(idempotency_key, status);
CREATE TABLE IF NOT EXISTS op_item (
    item_id TEXT PRIMARY KEY,
    id TEXT,
    op_id TEXT,
    src_sid TEXT,
    dst_sid TEXT,
    sid TEXT,
    action TEXT,
    status TEXT,
    from_uid TEXT,
    to_uid TEXT,
    title TEXT,
    pre_row_json TEXT,
    post_row_json TEXT,
    pre_hash TEXT,
    post_hash TEXT,
    switch_ids_json TEXT DEFAULT '[]',
    files_json TEXT DEFAULT '{}',
    extras_json TEXT DEFAULT '{}',
    error TEXT
);
CREATE INDEX IF NOT EXISTS idx_item_op ON op_item(op_id);
CREATE TABLE IF NOT EXISTS tool_group (
    group_id TEXT PRIMARY KEY,
    name TEXT,
    color TEXT DEFAULT '',
    mode TEXT DEFAULT 'copy',
    target_policy TEXT DEFAULT 'to_target',
    fixed_target_uid TEXT DEFAULT '',
    trigger_manual INTEGER DEFAULT 1,
    trigger_relay INTEGER DEFAULT 0,
    conflict_policy TEXT DEFAULT 'pause',
    cloud_policy TEXT DEFAULT 'skip',
    extras_json TEXT DEFAULT '{}',
    enabled INTEGER DEFAULT 1,
    rule_rev INTEGER DEFAULT 1,
    member_sids_json TEXT DEFAULT '[]',
    excluded_sids_json TEXT DEFAULT '[]',
    filter_json TEXT DEFAULT '{}',
    allowed_target_uids_json TEXT DEFAULT '[]',
    created_at TEXT,
    updated_at TEXT
);
CREATE TABLE IF NOT EXISTS lineage_meta (
    key TEXT PRIMARY KEY,
    value TEXT
);
"""


def _open_lineage(init=True):
    path = lineage_db_path()
    if init:
        ensure_dir(os.path.dirname(path) or ".")
    con = sqlite3.connect(path, timeout=15, isolation_level=None)
    if init:
        con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA foreign_keys=ON")
    con.execute("PRAGMA busy_timeout=15000")
    if init:
        key = os.path.abspath(path).lower()
        with _SCHEMA_LOCK:
            if key not in _SCHEMA_READY:
                con.executescript(SCHEMA_SQL)
                if "tool_group" in _tables(con) and "allowed_target_uids_json" not in _cols(con, "tool_group"):
                    con.execute("ALTER TABLE tool_group ADD COLUMN allowed_target_uids_json TEXT DEFAULT '[]'")
                if "instance" in _tables(con) and "fp_mask_hash" not in _cols(con, "instance"):
                    con.execute("ALTER TABLE instance ADD COLUMN fp_mask_hash TEXT")
                _SCHEMA_READY.add(key)
    return con


def _open_lineage_ro():
    """只读打开 lineage.db（mode=ro + query_only=ON，绝不写 WAL/建表）。

    若账本文件尚不存在，返回一个内存中的空账本连接（不创建磁盘文件），由调用方按空账本处理。
    """
    path = lineage_db_path()
    if os.path.isfile(path):
        uri = _sqlite_ro_uri(path)
        con = sqlite3.connect(uri, uri=True, timeout=5, isolation_level=None)
        con.execute("PRAGMA busy_timeout=5000")
        con.execute("PRAGMA query_only=ON")
        return con
    con = sqlite3.connect(":memory:")
    con.executescript(SCHEMA_SQL)
    con.execute("PRAGMA query_only=ON")
    return con


def ensure_schema():
    con = _open_lineage(True)
    con.close()
    return True


def _next_logical_id(con):
    return "lg-" + uuid.uuid4().hex[:16]


def _next_code(con):
    row = con.execute(
        "SELECT COALESCE(MAX(CAST(SUBSTR(code, 3) AS INTEGER)), 0) + 1 "
        "FROM logical_session WHERE code LIKE 'L-%'"
    ).fetchone()
    n = int(row[0]) if row and row[0] is not None else 1
    return "L-%04d" % max(1, n)


def _create_logical(con, logical_id=None, title="", confidence="unknown",
                    origin_label="本机已有会话（来源未观测到工具内创建记录）"):
    lid = logical_id or _next_logical_id(con)
    ts = now_iso()
    row = con.execute("SELECT logical_id FROM logical_session WHERE logical_id=?", (lid,)).fetchone()
    if not row:
        con.execute(
            "INSERT INTO logical_session(logical_id, code, title, origin_confidence, origin_label, created_at, updated_at) "
            "VALUES (?,?,?,?,?,?,?)",
            (lid, _next_code(con), title or "", confidence, origin_label, ts, ts),
        )
    return lid


def _register_alias(con, sid, logical_id):
    if not sid or not logical_id:
        return
    con.execute(
        "INSERT INTO family_alias(sid, logical_id, updated_at) VALUES (?,?,?) "
        "ON CONFLICT(sid) DO UPDATE SET logical_id=excluded.logical_id, updated_at=excluded.updated_at",
        (sid, logical_id, now_iso()),
    )


def _logical_for_sid(con, sid):
    r = con.execute("SELECT logical_id FROM family_alias WHERE sid=?", (sid,)).fetchone()
    if r and r[0]:
        return r[0]
    r = con.execute("SELECT logical_id FROM instance WHERE sid=?", (sid,)).fetchone()
    return r[0] if r and r[0] else None


def _ensure_logical_for_sid(con, sid, title="", prefer_new=False):
    lid = None if prefer_new else _logical_for_sid(con, sid)
    if not lid:
        lid = _create_logical(con, title=title)
        _register_alias(con, sid, lid)
    else:
        _register_alias(con, sid, lid)
    return lid


def _family_sids(con, logical_id, extra_sids=(), persist=False):
    """返回家族的遮蔽 sid 集合；默认只读（persist=False）不写 family_alias，供 diff/overview/passport 等只读接口调用。"""
    sids = set(x for x in (extra_sids or ()) if x)
    if logical_id:
        for r in con.execute("SELECT sid FROM family_alias WHERE logical_id=?", (logical_id,)).fetchall():
            if r[0]:
                sids.add(r[0])
        for r in con.execute("SELECT sid FROM instance WHERE logical_id=?", (logical_id,)).fetchall():
            if r[0]:
                sids.add(r[0])
        ev_rows = con.execute(
            "SELECT sid, src_sid, dst_sid FROM lineage_event WHERE logical_id=?",
            (logical_id,),
        ).fetchall()
        ev_sids = set()
        for sid, s_src, s_dst in ev_rows:
            for v in (sid, s_src, s_dst):
                if v:
                    ev_sids.add(v)
        sids.update(ev_sids)
        if persist:
            # 补齐事件里出现过的历史别名到 family_alias（仅写路径显式开启）。
            have = {r[0] for r in con.execute(
                "SELECT sid FROM family_alias WHERE logical_id=?", (logical_id,)
            ).fetchall() if r[0]}
            for x in sorted(ev_sids - have):
                _register_alias(con, x, logical_id)
    return sids


# ---------------------------------------------------------------------------
# 转录定位与规范化指纹
# ---------------------------------------------------------------------------

ORIGIN_RE = re.compile(r'"type"\s*:\s*"toolbox-origin"')  # 兼容保留；内部判定统一使用 is_origin_line


def is_origin_line(line):
    """严格判定一行是否为 toolbox-origin 标记 JSON 行（正文里提到该字符串的消息行返回 False）。"""
    if not line or "toolbox-origin" not in line:
        return False
    try:
        obj = json.loads(line)
    except Exception:
        return False
    return isinstance(obj, dict) and obj.get("type") == "toolbox-origin"


def _sid_regex(sids):
    vals = sorted({str(s) for s in sids if s}, key=len, reverse=True)
    if not vals:
        return None
    return re.compile("|".join(re.escape(s) for s in vals))


def _boundary_replace(text, old_sid, new_sid):
    if not old_sid or old_sid == new_sid:
        return text
    rx = re.compile(r"(?<![0-9A-Za-z_-])" + re.escape(old_sid) + r"(?![0-9A-Za-z_-])")
    return rx.sub(lambda _m: new_sid, text)


def _jsonl_index(force=False):
    root = os.path.abspath(projects_dir())
    now = time.time()
    if not force and _JSONL_CACHE["root"] == root and now - _JSONL_CACHE["time"] < 2.0:
        return _JSONL_CACHE["map"]
    out = {}
    if os.path.isdir(root):
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if d != "subagents" and not d.startswith(".wbt-")]
            parts = os.path.relpath(dirpath, root).split(os.sep)
            if "subagents" in parts:
                continue
            for name in filenames:
                if not name.endswith(".jsonl") or name.startswith(".wbt-"):
                    continue
                stem = name[:-6]
                p = os.path.join(dirpath, name)
                if stem not in out:
                    out[stem] = p
    _JSONL_CACHE.update({"time": now, "root": root, "map": out})
    return out


def _invalidate_jsonl_cache():
    _JSONL_CACHE["time"] = 0.0


def _find_jsonl(sid, cwd=None):
    idx = _jsonl_index()
    p = idx.get(sid)
    if p and os.path.isfile(p):
        return p
    if cwd:
        slug = re.sub(r"[^0-9A-Za-z._-]+", "-", str(cwd)).strip("-")
        for cand in (slug, str(cwd).replace(":", "").replace("\\", "-").replace("/", "-")):
            cp = os.path.join(projects_dir(), cand, sid + ".jsonl")
            if os.path.isfile(cp):
                return cp
    return _jsonl_index(True).get(sid)


def _hash_seq(seq):
    if seq is None:
        return None
    return hashlib.sha256("".join(seq).encode("utf-8")).hexdigest()


def _normalize_line(line, rx, is_origin=None):
    s = line.rstrip("\r\n")
    if not s.strip():
        return None
    if is_origin is None:
        is_origin = is_origin_line(s)
    if is_origin:
        return None
    if rx is not None:
        s = rx.sub("<WB_SID>", s)
    return hashlib.sha256(s.encode("utf-8", errors="surrogatepass")).hexdigest()[:24]


def _fingerprint_file(path, mask_sids, with_raw=False):
    """返回 (content_hash, seq, info_dict)；文件缺失时 hash/seq 为 None。"""
    if not path or not os.path.isfile(path):
        return None, None, {"raw_lines": [] if with_raw else None, "messages": 0, "size_bytes": 0}
    try:
        st = os.stat(path)
    except OSError:
        return None, None, {"raw_lines": [] if with_raw else None, "messages": 0, "size_bytes": 0}
    rx = _sid_regex(mask_sids)
    seq = []
    raw_lines = [] if with_raw else None
    msg_count = 0
    try:
        with open(path, "rb") as fb:
            for bline in fb:
                line = bline.decode("utf-8", errors="replace")
                if with_raw:
                    raw_lines.append(line)
                is_origin = is_origin_line(line)
                if is_origin:
                    continue
                h = _normalize_line(line, rx, is_origin=False)
                if h is None:
                    continue
                seq.append(h)
                if '"type"' in line and '"message"' in line:
                    try:
                        if json.loads(line).get("type") == "message":
                            msg_count += 1
                    except Exception:
                        pass
    except OSError:
        return None, None, {"raw_lines": raw_lines, "messages": 0, "size_bytes": st.st_size}
    ch = _hash_seq(seq)
    info = {
        "raw_lines": raw_lines,
        "messages": msg_count,
        "size_bytes": st.st_size,
        "mtime": st.st_mtime,
    }
    return ch, seq, info


def _mask_key(mask_sids):
    """家族遮蔽 sid 集合的稳定哈希（排序去重后 sha1），用于校验缓存是否对应同一遮蔽口径。"""
    joined = "\n".join(sorted({str(s) for s in (mask_sids or ()) if s}))
    return hashlib.sha1(joined.encode("utf-8")).hexdigest()


def _save_fingerprint_cache_batch(rows, con_l=None):
    """批量写回 instance 指纹缓存（best-effort，失败整体 rollback 不影响主流程）。"""
    if not rows:
        return
    sql = (
        "UPDATE instance SET content_hash=?, seq_json=?, file_mtime=?, file_size=?, "
        "messages=?, fp_mask_hash=? WHERE sid=?"
    )
    if con_l is not None:
        if getattr(con_l, "in_transaction", False):
            # 调用方显式事务内：直接随事务写入，不自行 COMMIT/ROLLBACK。
            try:
                con_l.executemany(sql, rows)
            except Exception:  # noqa: BLE001
                pass
            return
        try:
            con_l.execute("BEGIN IMMEDIATE")
            con_l.executemany(sql, rows)
            con_l.execute("COMMIT")
        except Exception:  # noqa: BLE001
            with contextlib.suppress(Exception):
                con_l.execute("ROLLBACK")
        return
    con = None
    try:
        con = _open_lineage(True)
        with contextlib.suppress(Exception):
            con.execute("PRAGMA busy_timeout=3000")
        con.execute("BEGIN IMMEDIATE")
        con.executemany(sql, rows)
        con.execute("COMMIT")
    except Exception:  # noqa: BLE001
        if con is not None:
            with contextlib.suppress(Exception):
                con.execute("ROLLBACK")
    finally:
        if con is not None:
            with contextlib.suppress(Exception):
                con.close()


def _fingerprint_many_cached(con_l, entries, with_raw=False, write_cache=True):
    """批量按缓存计算指纹。entries 为 [(sid, path, mask_sids), ...]，返回平行列表 [(ch, seq, info), ...]。

    一次批量 IN 查询预读缓存（每批 <=400 占位符），仅当 mtime/size 与 mask_hash 同时匹配才命中；
    miss 调 _fingerprint_file 真算并批量写回 instance。with_raw=True 一律绕过缓存直算。
    """
    results = [None] * len(entries)
    uniq_sids = list(dict.fromkeys([e[0] for e in entries if e and e[0]]))
    cache_rows = {}
    if con_l is not None and uniq_sids and not with_raw:
        has_mask_col = False
        with contextlib.suppress(Exception):
            has_mask_col = "fp_mask_hash" in _cols(con_l, "instance")
        sel_extra = ", fp_mask_hash" if has_mask_col else ", NULL"
        for i in range(0, len(uniq_sids), 400):
            chunk = uniq_sids[i:i + 400]
            ph = ",".join("?" * len(chunk))
            try:
                rows = con_l.execute(
                    "SELECT sid, content_hash, seq_json, file_mtime, file_size, messages%s "
                    "FROM instance WHERE sid IN (%s)" % (sel_extra, ph),
                    chunk,
                ).fetchall()
            except Exception:  # noqa: BLE001
                continue
            for r in rows:
                cache_rows[r[0]] = r[1:]

    miss_writes = []
    for idx, (sid, path, mask_sids) in enumerate(entries):
        mk = _mask_key(mask_sids)
        hit = None
        if not with_raw and path:
            st = None
            with contextlib.suppress(OSError):
                st = os.stat(_win_lp(path))
            crow = cache_rows.get(sid) if st is not None else None
            if crow:
                ch_c, seq_c, fm, fs, msgs, fmh = crow
                if (ch_c and seq_c and fmh and fmh == mk and fs is not None and fm is not None
                        and int(fs) == st.st_size and abs(float(fm) - st.st_mtime) <= 1e-4):
                    try:
                        seq_obj = json.loads(seq_c)
                    except Exception:  # noqa: BLE001
                        seq_obj = None
                    if isinstance(seq_obj, list):
                        hit = (ch_c, seq_obj, {
                            "raw_lines": None,
                            "messages": int(msgs or 0),
                            "size_bytes": st.st_size,
                            "mtime": st.st_mtime,
                            "fp_mask_hash": mk,
                        })
        if hit is not None:
            results[idx] = hit
            continue
        ch, seq, info = _fingerprint_file(path, mask_sids, with_raw=with_raw)
        info["fp_mask_hash"] = mk
        results[idx] = (ch, seq, info)
        if not with_raw and ch is not None and info.get("mtime") is not None and info.get("size_bytes") is not None:
            miss_writes.append((
                ch, _j(seq), info.get("mtime"), info.get("size_bytes"),
                int(info.get("messages") or 0), mk, sid,
            ))
    if miss_writes and write_cache:
        _save_fingerprint_cache_batch(miss_writes, con_l=con_l)
    return results


def _compute_for_sids(sid, extra_sids=(), with_raw=False, con_l=None, use_cache=True, jsonl_path=None):
    own = con_l is None
    con = con_l or _open_lineage(True)
    try:
        lid = _logical_for_sid(con, sid)
        mask = _family_sids(con, lid) | {sid} | set(extra_sids or ())
        row = con.execute("SELECT cwd FROM instance WHERE sid=?", (sid,)).fetchone()
        cwd = row[0] if row else None
        p = jsonl_path or _find_jsonl(sid, cwd)
        if use_cache and not with_raw:
            ch, seq, info = _fingerprint_many_cached(con, [(sid, p, mask)], with_raw=False)[0]
        else:
            ch, seq, info = _fingerprint_file(p, mask, with_raw=with_raw)
            info["fp_mask_hash"] = _mask_key(mask)
    finally:
        if own:
            con.close()
    info["path"] = p
    info["logical_id"] = lid
    return ch, seq, info


def _save_instance_hash(sid, ch, seq, info, mask_sids=None):
    con = _open_lineage(True)
    try:
        fp_mh = _mask_key(mask_sids) if mask_sids is not None else (info or {}).get("fp_mask_hash")
        con.execute("BEGIN IMMEDIATE")
        con.execute(
            "UPDATE instance SET content_hash=?, seq_json=?, file_mtime=?, file_size=?, messages=?, fp_mask_hash=? WHERE sid=?",
            (ch, _j(seq) if seq is not None else None, info.get("mtime"), info.get("size_bytes"),
             info.get("messages", 0), fp_mh, sid),
        )
        con.execute("COMMIT")
    except Exception:
        with contextlib.suppress(Exception):
            con.execute("ROLLBACK")
    finally:
        con.close()


def scan_fingerprints(uid=None):
    """同步计算本地存活会话指纹并逐文件短事务落库。"""
    con_w = _open_workbuddy_ro()
    try:
        sql = "SELECT id, user_id, cwd FROM sessions WHERE transport='local' AND " + LIVE_SQL
        args = []
        if uid:
            sql += " AND user_id=?"
            args.append(uid)
        rows = con_w.execute(sql, args).fetchall()
    finally:
        con_w.close()
    con_l = _open_lineage(True)
    try:
        for sid, _u, _c in rows:
            if not _logical_for_sid(con_l, sid):
                _ensure_logical_for_sid(con_l, sid)
        con_l.commit()
    except Exception:
        with contextlib.suppress(Exception):
            con_l.rollback()
    finally:
        con_l.close()
    scanned = 0
    for sid, _u, cwd in rows:
        ch, seq, info = _compute_for_sids(sid, with_raw=False)
        info["mtime"] = info.get("mtime") or (
            os.stat(info["path"]).st_mtime if info.get("path") and os.path.isfile(info["path"]) else 0
        )
        _save_instance_hash(sid, ch, seq, info)
        scanned += 1
    return {"ok": True, "scanned": scanned, "total_local": len(rows),
            "report": "已完成 %d/%d 个本地会话的指纹扫描" % (scanned, len(rows))}


def migration_lock(timeout_ms=15000):
    """返回跨进程迁移互斥锁上下文管理器，供 wb_toolbox 旧清单回滚等复用。"""
    return _MigrationLock(timeout_ms=timeout_ms)


# ---------------------------------------------------------------------------
# 账号、空间、edge 映射辅助
# ---------------------------------------------------------------------------

def _current_uid_safe():
    fn = _HOOKS.get("current_uid")
    if callable(fn):
        with contextlib.suppress(Exception):
            return fn()
    if _HOOKS.get("resolve_account"):
        try:
            ctx = _HOOKS["resolve_account"](None)
            if isinstance(ctx, dict) and ctx.get("uid"):
                return ctx["uid"]
        except Exception:
            pass
    # 轻量兜底：注册表/配置里 active 账号。
    reg = _read_json(os.path.join(data_dir(), "accounts.json"), {}) or {}
    for a in reg.get("accounts") or []:
        if isinstance(a, dict) and a.get("active") and a.get("uid"):
            return a["uid"]
    return None


def _accounts_info():
    """返回 (uid -> meta, active_uid)。绝不读取或返回 token。"""
    by_uid = {}
    reg = {}
    if _HOOKS.get("load_registry"):
        try:
            reg = _HOOKS["load_registry"]() or {}
        except Exception:
            reg = {}
    if not reg:
        reg = _read_json(os.path.join(data_dir(), "accounts.json"), {}) or {}
    active_uid = _current_uid_safe()
    for e in reg.get("accounts") or []:
        if not isinstance(e, dict) or not e.get("uid"):
            continue
        uid_v = str(e["uid"])
        name = e.get("name") or e.get("nickname") or uid_v[:8]
        by_uid[uid_v] = {
            "uid": uid_v, "name": e.get("name") or name,
            "nickname": e.get("nickname"), "label": name,
            "bound": True, "active": bool(e.get("active")) or uid_v == active_uid,
        }
    disc = []
    if _HOOKS.get("discover_accounts"):
        try:
            disc = _HOOKS["discover_accounts"]() or []
        except Exception:
            disc = []
    for d in disc:
        if not isinstance(d, dict) or not d.get("uid"):
            continue
        uid_v = str(d["uid"])
        label = d.get("name") or d.get("nickname") or d.get("label") or uid_v[:8]
        old = by_uid.get(uid_v)
        if old:
            if d.get("active"):
                old["active"] = True
            continue
        by_uid[uid_v] = {
            "uid": uid_v, "name": d.get("name"), "nickname": d.get("nickname"),
            "label": label, "bound": bool(d.get("bound")), "active": bool(d.get("active")),
        }
    return by_uid, active_uid


def _label_for_uid(uid, uid_map=None):
    if not uid:
        return ""
    if uid_map and uid in uid_map:
        return uid_map[uid]["label"]
    uid_map, _ = _accounts_info()
    if uid in uid_map:
        return uid_map[uid]["label"]
    return str(uid)[:8]


def _space_map(con_w=None):
    own = con_w is None
    con = con_w or _open_workbuddy_ro()
    try:
        if "spaces" not in _tables(con):
            return {}
        cur = con.execute("SELECT * FROM spaces")
        out = {}
        for r in cur.fetchall():
            d = _row_dict(cur, r)
            out[d["id"]] = d
        return out
    finally:
        if own:
            con.close()


def _edge_mapping_info(sids=None):
    """扫描 workbuddy_root()/edge-sync-mapping*.db（只读）-> {sid: set(channels)}。"""
    result = collections.defaultdict(set)
    files = sorted(glob.glob(os.path.join(workbuddy_root(), "edge-sync-mapping*.db")))
    sid_list = [s for s in (sids or []) if s]
    for f in files:
        if not os.path.isfile(f):
            continue
        con = None
        try:
            con = sqlite3.connect(_sqlite_ro_uri(f), uri=True, timeout=3)
            con.execute("PRAGMA busy_timeout=3000")
            tabs = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
            if "edge_sync_mapping" not in tabs:
                continue
            if sids is not None and not sid_list:
                continue
            batches = [None] if sids is None else list(_batched(sid_list, 500))
            for chunk in batches:
                if chunk is None:
                    cur = con.execute("SELECT session_id, msg_channel FROM edge_sync_mapping")
                else:
                    ph = ",".join("?" * len(chunk))
                    cur = con.execute(
                        "SELECT session_id, msg_channel FROM edge_sync_mapping WHERE session_id IN (%s)" % ph,
                        chunk,
                    )
                for sid, ch in cur.fetchall():
                    if sid and ch:
                        result[sid].add(str(ch))
        except sqlite3.Error:
            continue
        finally:
            if con is not None:
                con.close()
    return {k: sorted(v) for k, v in result.items()}


# ---------------------------------------------------------------------------
# reconcile、历史清单回填、prepared 恢复
# ---------------------------------------------------------------------------

def _insert_event(con, event_key=None, logical_id=None, at=None, type_="move",
                  from_uid=None, from_label=None, to_uid=None, to_label=None,
                  sid=None, src_sid=None, dst_sid=None, confidence="observed",
                  ref=None, op_id=None, description=""):
    con.execute(
        "INSERT OR IGNORE INTO lineage_event"
        "(event_key, logical_id, at, type, from_uid, from_label, to_uid, to_label, sid, src_sid, dst_sid,"
        " confidence, ref, op_id, description) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (event_key, logical_id, at or now_iso(), type_, from_uid, from_label, to_uid, to_label,
         sid, src_sid, dst_sid, confidence, ref, op_id, description),
    )


def _upsert_instance_row(con, sid, logical_id, row, **extra):
    existing = con.execute("SELECT sid FROM instance WHERE sid=?", (sid,)).fetchone()
    vals = {
        "sid": sid,
        "logical_id": logical_id,
        "last_uid": row.get("user_id"),
        "title": row.get("title"),
        "custom_title": row.get("custom_title"),
        "space_id": row.get("space_id"),
        "cwd": row.get("cwd"),
        "transport": row.get("transport") or "local",
        "updated_at": row.get("updated_at"),
        "updated_at_iso": now_iso(),
    }
    vals.update(extra)
    if "content_hash" in vals and "fp_mask_hash" not in vals:
        # 外部直接写入 content_hash 而不同步 mtime/size/mask 时，清掉旧 mask_hash 防止误命中缓存。
        vals["fp_mask_hash"] = None
    if existing:
        # 增量更新：保留 content_hash/is_clone/origin_kind/cloned_from_sid/recycled_at 等未显式传入字段。
        sets = ",".join("%s=?" % k for k in vals)
        con.execute("UPDATE instance SET %s WHERE sid=?" % sets, list(vals.values()) + [sid])
    else:
        defaults = {
            "content_hash": None, "seq_json": None, "file_mtime": None, "file_size": None, "fp_mask_hash": None,
            "messages": 0, "is_clone": 0, "cloned_from_sid": None,
            "origin_kind": "existing", "exclude_usage": 1, "recycled_at": None, "first_preview": "",
        }
        for k, v in defaults.items():
            vals.setdefault(k, v)
        cols = list(vals.keys())
        con.execute(
            "INSERT INTO instance(%s) VALUES (%s)" % (",".join(cols), ",".join("?" * len(cols))),
            [vals[k] for k in cols],
        )


def _reconcile(con_l):
    con_l.execute("BEGIN IMMEDIATE")
    try:
        con_w = _open_workbuddy_ro()
        try:
            cur = con_w.execute(
                "SELECT * FROM sessions WHERE (transport='local' OR transport='cloud' OR transport IS NULL) AND " + LIVE_SQL
            )
            rows = [_row_dict(cur, r) for r in cur.fetchall()]
        finally:
            con_w.close()
        for row in rows:
            sid = row["id"]
            lid = _logical_for_sid(con_l, sid)
            old = con_l.execute("SELECT last_uid FROM instance WHERE sid=?", (sid,)).fetchone()
            old_uid = old[0] if old else None
            if not lid:
                lid = _create_logical(con_l, title=row.get("title") or "")
            _register_alias(con_l, sid, lid)
            _upsert_instance_row(con_l, sid, lid, row)
            if old_uid and old_uid != row.get("user_id"):
                latest = con_l.execute(
                    "SELECT type, to_uid FROM lineage_event WHERE sid=? OR src_sid=? OR dst_sid=? "
                    "ORDER BY id DESC LIMIT 1",
                    (sid, sid, sid),
                ).fetchone()
                covered = False
                if latest:
                    ltype, lto = latest
                    if ltype in ("move", "rollback") and lto == row.get("user_id"):
                        covered = True
                    if ltype == "external_move" and lto == row.get("user_id"):
                        covered = True
                if not covered:
                    lbl = row.get("user_id") or ""
                    _insert_event(
                        con_l, event_key=None, logical_id=lid, type_="external_move",
                        from_uid=old_uid, to_uid=row.get("user_id"),
                        sid=sid, src_sid=sid, confidence="observed",
                        description="扫描发现会话已不在原记录账号（外部变更），当前归属 %s" % lbl,
                    )
        con_l.execute("COMMIT")
    except Exception:
        with contextlib.suppress(Exception):
            con_l.execute("ROLLBACK")
        raise


def _backfill_manifests(con_l):
    bdir = backups_dir()
    if not os.path.isdir(bdir):
        return
    files = sorted(
        f for f in glob.glob(os.path.join(bdir, "migrate-*.json"))
        if os.path.isfile(f)
    )
    uid_map, _ = _accounts_info()
    for fp in files:
        name = os.path.basename(fp)
        m = _read_json(fp, None)
        if not isinstance(m, dict):
            continue
        state_val = m.get("rolled_back_at") or ""
        meta_key = "manifest_import:" + name
        row = con_l.execute("SELECT value FROM lineage_meta WHERE key=?", (meta_key,)).fetchone()
        if row and row[0] == state_val:
            continue
        op_id = m.get("op_id")
        is_own = False
        if op_id and con_l.execute("SELECT 1 FROM op_batch WHERE op_id=?", (op_id,)).fetchone():
            is_own = True
        con_l.execute("BEGIN IMMEDIATE")
        try:
            if not is_own:
                from_uid = (m.get("from") or {}).get("uid")
                from_label = (m.get("from") or {}).get("name") or _label_for_uid(from_uid, uid_map)
                to_uid = (m.get("to") or {}).get("uid")
                to_label = (m.get("to") or {}).get("name") or _label_for_uid(to_uid, uid_map)
                mode = m.get("mode") or "move"
                for sid in m.get("session_ids") or []:
                    lid = _logical_for_sid(con_l, sid)
                    if not lid:
                        lid = _create_logical(con_l, title="", confidence="manifest",
                                              origin_label="由历史迁移清单回填")
                    ls = con_l.execute(
                        "SELECT origin_confidence FROM logical_session WHERE logical_id=?", (lid,)
                    ).fetchone()
                    if ls and (ls[0] in (None, "unknown")):
                        con_l.execute(
                            "UPDATE logical_session SET origin_confidence='manifest', origin_label=?, updated_at=? "
                            "WHERE logical_id=?",
                            ("由历史迁移清单回填", now_iso(), lid),
                        )
                    _register_alias(con_l, sid, lid)
                    _insert_event(
                        con_l, event_key="manifest:%s:%s:move" % (name, sid), logical_id=lid,
                        at=m.get("created_at"), type_="move",
                        from_uid=from_uid, from_label=from_label, to_uid=to_uid, to_label=to_label,
                        sid=sid, src_sid=sid, confidence="manifest", ref=name,
                        description="历史迁移清单回填：%s → %s（%s）" % (from_label, to_label, mode),
                    )
                    if m.get("rolled_back_at"):
                        _insert_event(
                            con_l, event_key="manifest:%s:%s:rollback" % (name, sid), logical_id=lid,
                            at=m.get("rolled_back_at"), type_="rollback",
                            from_uid=to_uid, from_label=to_label, to_uid=from_uid, to_label=from_label,
                            sid=sid, src_sid=sid, confidence="manifest", ref=name,
                            description="历史清单回滚：由 %s 退回 %s" % (to_label, from_label),
                        )
            con_l.execute(
                "INSERT INTO lineage_meta(key, value) VALUES (?,?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                (meta_key, state_val),
            )
            con_l.execute("COMMIT")
        except Exception:
            with contextlib.suppress(Exception):
                con_l.execute("ROLLBACK")
            raise


def _recover_prepared_inner():
    con_l = _open_lineage(True)
    committed = 0
    failed = 0
    try:
        cur = con_l.execute("SELECT * FROM op_batch WHERE status IN ('prepared','committing')")
        batches = [_row_dict(cur, r) for r in cur.fetchall()]
        if not batches:
            return {"committed": 0, "failed": 0}
        con_w = _open_workbuddy_ro()
        try:
            for b in batches:
                oid = b.get("op_id") or b.get("id")
                items = [_row_dict(r_c, r) for r_c in [con_l.execute(
                    "SELECT * FROM op_item WHERE COALESCE(op_id, id)=?", (oid,)
                )] for r in r_c.fetchall()]
                checks = []
                if items:
                    for it in items:
                        act = it.get("action") or b.get("mode") or "copy"
                        if act in ("skip", "blocked", "noop") or it.get("status") in ("skipped", "failed"):
                            continue
                        dst = it.get("dst_sid") or (it.get("src_sid") if act in ("move", "fast_forward") else None)
                        post = _loads(it.get("post_row_json"), {})
                        exp_uid = post.get("user_id") or b.get("to_uid")
                        if act == "fast_forward":
                            # 快进批次以目标文件哈希是否等于 post_hash 为准（有记录时）。
                            if dst and it.get("post_hash"):
                                _ch, _sq, _inf = _compute_for_sids(dst, extra_sids=(it.get("src_sid"),))
                                checks.append(_ch == it.get("post_hash"))
                            else:
                                checks.append(False)
                            continue
                        if not dst:
                            checks.append(False)
                            continue
                        srow = con_w.execute(
                            "SELECT id, user_id, deleted_at FROM sessions WHERE id=?", (dst,)
                        ).fetchone()
                        ok_one = bool(srow) and (
                            srow[2] is None or str(srow[2]) in ("-1", "") or srow[2] == -1
                        ) and (not exp_uid or srow[1] == exp_uid)
                        checks.append(ok_one)
                else:
                    exp = _loads(b.get("expected_json"), {})
                    exp_list = exp.get("items") or []
                    if exp_list:
                        for e in exp_list:
                            dst = e.get("dst_sid") or e.get("id")
                            r = con_w.execute("SELECT user_id FROM sessions WHERE id=?", (dst,)).fetchone() if dst else None
                            checks.append(bool(r) and (not e.get("to_uid") or r[0] == e.get("to_uid")))
                    else:
                        checks.append(False)
                all_ok = bool(checks) and all(checks)
                summary = _loads(b.get("summary_json"), {})
                if all_ok:
                    con_l.execute("BEGIN IMMEDIATE")
                    try:
                        con_l.execute(
                            "UPDATE op_batch SET status='committed', committed_at=COALESCE(committed_at, ?), "
                            "status_label='已提交（中断恢复确认）' WHERE COALESCE(op_id, id)=?",
                            (now_iso(), oid),
                        )
                        for it in items:
                            if (it.get("action") or "") in ("skip", "blocked", "noop"):
                                con_l.execute("UPDATE op_item SET status='skipped' WHERE item_id=?", (it.get("item_id"),))
                                continue
                            con_l.execute("UPDATE op_item SET status='committed' WHERE item_id=?", (it.get("item_id"),))
                            src = it.get("src_sid")
                            dst = it.get("dst_sid") or src
                            lid = _logical_for_sid(con_l, dst) or _logical_for_sid(con_l, src)
                            act = it.get("action") or b.get("mode")
                            if lid and src and dst:
                                _insert_event(
                                    con_l,
                                    event_key="recover:%s:%s:%s" % (oid, src, dst), logical_id=lid,
                                    type_="move" if act == "move" else ("fast_forward" if act == "fast_forward" else "copy"),
                                    from_uid=it.get("from_uid") or b.get("from_uid"), to_uid=it.get("to_uid") or b.get("to_uid"),
                                    sid=src if act == "move" else dst, src_sid=src, dst_sid=dst,
                                    confidence="observed", ref=b.get("manifest_path"), op_id=oid,
                                    description="中断恢复确认已提交：" + str(act),
                                )
                        con_l.execute("COMMIT")
                    except Exception:
                        with contextlib.suppress(Exception):
                            con_l.execute("ROLLBACK")
                        raise
                    committed += 1
                else:
                    summary["error"] = "中断恢复：数据库未检测到完整预期写入，标记 failed（未自动改动会话库）"
                    con_l.execute(
                        "UPDATE op_batch SET status='failed', status_label='未完成（已安全终止）', summary_json=? "
                        "WHERE COALESCE(op_id, id)=?",
                        (_j(summary), oid),
                    )
                    con_l.commit()
                    failed += 1
        finally:
            con_w.close()
    finally:
        con_l.close()
    return {"committed": committed, "failed": failed}


def recover_prepared():
    """非阻塞（200ms 短超时）尝试获取迁移互斥锁后恢复中断批次；拿不到锁说明有迁移正在执行，立即跳过。"""
    try:
        with _MigrationLock(timeout_ms=200):
            return _recover_prepared_inner()
    except Exception as e:
        if getattr(e, "code", None) in ("LOCK_TIMEOUT", "LOCK_ERROR"):
            return {"committed": 0, "failed": 0, "skipped": True}
        raise


# ---------------------------------------------------------------------------
# overview / familyObj / passport / diff / candidates
# ---------------------------------------------------------------------------

def _family_obj(con_l, ls_row, rows_by_sid, uid_map, space_map, title_counts,
                include_cloud=False, fresh_hash=None, pre=None):
    lid = ls_row["logical_id"]
    sids = set()
    if pre is not None:
        sids |= pre["alias_sids"].get(lid, set())
        inst_map = pre["inst_by_lid"].get(lid, {})
        sids |= set(inst_map.keys())
    else:
        for r in con_l.execute("SELECT sid FROM family_alias WHERE logical_id=?", (lid,)).fetchall():
            sids.add(r[0])
        for r in con_l.execute("SELECT sid FROM instance WHERE logical_id=?", (lid,)).fetchall():
            sids.add(r[0])
        inst_map = {}
        icur = con_l.execute("SELECT * FROM instance WHERE logical_id=?", (lid,))
        for r in icur.fetchall():
            d = _row_dict(icur, r)
            inst_map[d["sid"]] = d
    live_rows = [rows_by_sid[s] for s in sids if s in rows_by_sid]
    local_rows = [r for r in live_rows if (r.get("transport") or "local") == "local"]
    cloud_rows = [r for r in live_rows if r.get("transport") == "cloud"]

    hashes = []
    for r in local_rows:
        h = (fresh_hash or {}).get(r["id"], inst_map.get(r["id"]) and inst_map[r["id"]].get("content_hash"))
        hashes.append(h)
    known_counts = collections.Counter(h for h in hashes if h)
    unhashed_n = sum(1 for h in hashes if not h)
    version_count = len(known_counts) + unhashed_n
    max_identical = max(list(known_counts.values()) + [1]) if local_rows else 0
    has_duplicates = any(v > 1 for v in known_counts.values())
    has_divergence = len(known_counts) > 1 or (len(known_counts) == 1 and unhashed_n > 0)

    if pre is not None:
        ev_c = pre["ev_cnts"].get(lid, {})
        cnts = {t: ev_c.get(t, 0) for t in ("move", "copy", "rollback")}
    else:
        cnts = {t: con_l.execute(
            "SELECT COUNT(*) FROM lineage_event WHERE logical_id=? AND type=?", (lid, t)
        ).fetchone()[0] for t in ("move", "copy", "rollback")}
    is_move_chain = cnts["move"] > 0 and cnts["copy"] == 0 and len({r["user_id"] for r in local_rows}) <= 1

    show_rows = local_rows + (cloud_rows if include_cloud else [])
    show_rows.sort(key=lambda r: r.get("updated_at") or 0, reverse=True)
    accounts = collections.OrderedDict()
    spaces_names = []
    for r in local_rows:
        u = r.get("user_id") or ""
        if u not in accounts:
            meta = uid_map.get(u, {})
            accounts[u] = {
                "uid": u, "label": meta.get("label") or _label_for_uid(u, uid_map),
                "bound": bool(meta.get("bound")), "active": bool(meta.get("active")), "count": 0,
            }
        accounts[u]["count"] += 1
        sp = space_map.get(r.get("space_id"))
        if sp and sp.get("name") and sp["name"] not in spaces_names:
            spaces_names.append(sp["name"])

    replicas = []
    for r in show_rows:
        sid = r["id"]
        inst = inst_map.get(sid) or {}
        u = r.get("user_id") or ""
        meta = uid_map.get(u, {})
        ch = (fresh_hash or {}).get(sid, inst.get("content_hash")) if (r.get("transport") or "local") == "local" else None
        if (r.get("transport") or "local") == "local" and pre is not None and "jsonl_idx" in pre:
            fpath = pre["jsonl_idx"].get(sid) or _find_jsonl(sid, r.get("cwd"))
        else:
            fpath = _find_jsonl(sid, r.get("cwd")) if (r.get("transport") or "local") == "local" else None
        size_b = inst.get("file_size") or (os.path.getsize(fpath) if fpath and os.path.isfile(fpath) else 0)
        replicas.append({
            "sid": sid,
            "uid": u,
            "account_label": meta.get("label") or _label_for_uid(u, uid_map),
            "bound": bool(meta.get("bound")),
            "title": _display_title(r),
            "messages": inst.get("messages") or 0,
            "content_hash": ch,
            "hash_short": (ch or "")[:10],
            "updated_at": r.get("updated_at"),
            "updated_text": fmt_ms(r.get("updated_at")),
            "size_bytes": size_b or 0,
            "is_clone": int(inst.get("is_clone") or 0),
            "transport": r.get("transport") or "local",
            "space_name": (space_map.get(r.get("space_id")) or {}).get("name") or "",
            "cloned_from_sid": inst.get("cloned_from_sid"),
            "origin_kind": inst.get("origin_kind") or "existing",
        })
    conf = ls_row.get("origin_confidence") or "unknown"
    latest = max([r.get("updated_at") or 0 for r in local_rows] or [0])
    t = ls_row.get("title") or (local_rows[0].get("title") if local_rows else "") or ""
    return {
        "logical_id": lid,
        "code": ls_row.get("code") or "",
        "title": t or "(无标题)",
        "origin_confidence": conf,
        "origin_confidence_label": CONFIDENCE_LABELS.get(conf, conf),
        "origin_label": ls_row.get("origin_label") or "",
        "replica_count": len(local_rows),
        "cloud_count": len(cloud_rows),
        "version_count": version_count,
        "max_identical": max_identical,
        "has_duplicates": has_duplicates,
        "has_divergence": has_divergence,
        "is_move_chain": is_move_chain,
        "move_count": cnts["move"],
        "copy_count": cnts["copy"],
        "rollback_count": cnts["rollback"],
        "same_title_count": max(0, (title_counts.get(t, 0) - 1)) if t else 0,
        "accounts": list(accounts.values()),
        "latest_updated": latest,
        "latest_updated_text": fmt_ms(latest),
        "space_names": spaces_names,
        "replicas": replicas,
    }


def _missing_local_fingerprints():
    con_w = _open_workbuddy_ro()
    try:
        sids = [r[0] for r in con_w.execute(
            "SELECT id FROM sessions WHERE transport='local' AND " + LIVE_SQL
        ).fetchall()]
    finally:
        con_w.close()
    con_l = _open_lineage(True)
    try:
        need = []
        for sid in sids:
            r = con_l.execute(
                "SELECT content_hash, file_mtime, file_size FROM instance WHERE sid=?", (sid,)
            ).fetchone()
            p = _find_jsonl(sid)
            if not p or not os.path.isfile(p):
                continue
            st = os.stat(p)
            if not r or not r[0] or r[1] is None or r[2] is None or abs((r[1] or 0) - st.st_mtime) > 1e-4 or r[2] != st.st_size:
                need.append(sid)
        return need
    finally:
        con_l.close()


def _start_bg_scan(sids):
    global _SCAN_THREAD, _SCAN_ACTIVE
    if not sids:
        return False
    with _SCAN_LOCK:
        if _SCAN_ACTIVE and _SCAN_THREAD and _SCAN_THREAD.is_alive():
            return True
        _SCAN_ACTIVE = True

        def _run():
            global _SCAN_ACTIVE
            try:
                todo = list(sids)
                for sid in todo:
                    try:
                        p = _find_jsonl(sid)
                        ch, seq, info = _compute_for_sids(sid)
                        if info.get("mtime") is None and p and os.path.isfile(p):
                            info["mtime"] = os.path.getsize(p) and os.stat(p).st_mtime
                        _save_instance_hash(sid, ch, seq, info)
                    except Exception:
                        continue
            finally:
                _SCAN_ACTIVE = False

        _SCAN_THREAD = threading.Thread(target=_run, name="wb-lineage-scan", daemon=True)
        _SCAN_THREAD.start()
        return True


def _extract_text_from_obj(obj):
    if not isinstance(obj, dict):
        return ""
    msg = obj.get("message") if isinstance(obj.get("message"), dict) else obj
    role = msg.get("role") or obj.get("role") or ""
    content = msg.get("content", msg.get("parts", msg.get("text", "")))
    texts = []

    def _walk(v):
        if isinstance(v, str):
            texts.append(v)
        elif isinstance(v, list):
            for x in v:
                _walk(x)
        elif isinstance(v, dict):
            if v.get("type") in (None, "text", "input_text", "output_text") and isinstance(v.get("text"), str):
                texts.append(v["text"])
            elif isinstance(v.get("text"), str) and len(v) <= 3:
                texts.append(v["text"])

    _walk(content)
    txt = " ".join(t for t in texts if t)
    txt = re.sub(r"<system-reminder[^>]*>.*?</system-reminder>", " ", txt, flags=re.DOTALL)
    txt = re.sub(r"<[^>]{3,80}>", " ", txt)
    txt = re.sub(r"\s+", " ", txt).strip()
    return role, txt[:240]


def _line_message_info(line):
    try:
        obj = json.loads(line)
    except Exception:
        return None
    if not isinstance(obj, dict) or obj.get("type") != "message":
        return None
    role, txt = _extract_text_from_obj(obj)
    at = obj.get("timestamp") or obj.get("createdAt") or ""
    return {"role": role or "assistant", "text": txt, "at": at}


def _pair_state(a_seq, b_seq):
    if a_seq is None or b_seq is None:
        return "Unknown", None, 0, 0, 0, None
    ch_a, ch_b = _hash_seq(a_seq), _hash_seq(b_seq)
    cp = 0
    for x, y in zip(a_seq, b_seq):
        if x != y:
            break
        cp += 1
    la = len(a_seq) - cp
    rb = len(b_seq) - cp
    if ch_a == ch_b:
        return "Identical", None, cp, la, rb, None
    if cp == len(a_seq) and cp < len(b_seq):
        # a 是 b 的严格前缀 => b 领先（FastForward）
        return "FastForward", "b", cp, la, rb, None
    if cp == len(b_seq) and cp < len(a_seq):
        return "Ahead", "a", cp, la, rb, None
    return "Diverge", None, cp, la, rb, None


def overview(uid=None):
    _open_lineage(True).close()
    with contextlib.suppress(Exception):
        recover_prepared()
    uid_map, _ = _accounts_info()

    con_w = _open_workbuddy_ro()
    try:
        cur = con_w.execute(
            "SELECT * FROM sessions WHERE (transport='local' OR transport='cloud' OR transport IS NULL) AND " + LIVE_SQL
        )
        all_live = [_row_dict(cur, r) for r in cur.fetchall()]
        space_map = _space_map(con_w)
    finally:
        con_w.close()
    rows_by_sid = {r["id"]: r for r in all_live}

    # 同一个 lineage.db 连接内完成 reconcile、回填写入与一次性预聚合（消除逐家族 N+1 SQL 往返）。
    con_l = _open_lineage(True)
    try:
        _reconcile(con_l)
        _backfill_manifests(con_l)
        cur = con_l.execute("SELECT * FROM logical_session")
        ls_rows = [_row_dict(cur, r) for r in cur.fetchall()]

        alias_sids = collections.defaultdict(set)
        for lg, s in con_l.execute("SELECT logical_id, sid FROM family_alias").fetchall():
            if lg and s:
                alias_sids[lg].add(s)
        inst_by_lid = collections.defaultdict(dict)
        icur = con_l.execute("SELECT * FROM instance")
        for r in icur.fetchall():
            d = _row_dict(icur, r)
            if d.get("logical_id"):
                inst_by_lid[d["logical_id"]][d["sid"]] = d
        ev_cnts = collections.defaultdict(collections.Counter)
        for lg, tp, n in con_l.execute(
            "SELECT logical_id, type, COUNT(*) FROM lineage_event GROUP BY logical_id, type"
        ).fetchall():
            if lg and tp:
                ev_cnts[lg][tp] = int(n or 0)

        fam_title_by_lid = {}
        for ls in ls_rows:
            lid_v = ls["logical_id"]
            rep_title = ""
            for idict in inst_by_lid.get(lid_v, {}).values():
                if idict.get("title"):
                    rep_title = idict["title"]
                    break
            fam_title_by_lid[lid_v] = rep_title or ls.get("title") or ""
        lid_by_title = collections.defaultdict(set)
        for lid_v, t in fam_title_by_lid.items():
            if t:
                lid_by_title[t].add(lid_v)
        title_lid_counts = {t: len(s) for t, s in lid_by_title.items()}

        pre = {
            "alias_sids": alias_sids, "inst_by_lid": inst_by_lid, "ev_cnts": ev_cnts,
            "jsonl_idx": dict(_jsonl_index()),
        }
        families = []
        for ls in ls_rows:
            f = _family_obj(con_l, ls, rows_by_sid, uid_map, space_map, title_lid_counts,
                            include_cloud=False, pre=pre)
            if uid and not any(a["uid"] == uid for a in f["accounts"]):
                # uid 过滤只保留该账号有相关本地副本或云副本的家族；未传则全量。
                continue
            families.append(f)
    finally:
        con_l.close()
    families.sort(key=lambda x: x.get("latest_updated") or 0, reverse=True)

    need_scan = _missing_local_fingerprints()
    scanning = _start_bg_scan(need_scan)
    with _SCAN_LOCK:
        if _SCAN_ACTIVE:
            scanning = True

    conf_counts = {"observed": 0, "manifest": 0, "inferred": 0, "unknown": 0}
    for f in families:
        conf_counts[f["origin_confidence"]] = conf_counts.get(f["origin_confidence"], 0) + 1
    summary = {
        "logical_count": len(families),
        "replica_count": sum(f["replica_count"] for f in families),
        "version_sum": sum(f["version_count"] for f in families),
        "max_identical": max([f["max_identical"] for f in families] + [0]),
        "diverged_families": sum(1 for f in families if f["has_divergence"]),
        "same_hash_groups": sum(
            1 for f in families if f["max_identical"] > 1
        ),
        "cloud_count": sum(f["cloud_count"] for f in families),
        "unhashed_replicas": len(need_scan),
        "scanning": bool(scanning),
    }
    return {"ok": True, "summary": summary, "confidence_counts": conf_counts, "families": families}


def _resolve_logical_key(key):
    con_l = _open_lineage(True)
    try:
        lid = None
        r = con_l.execute("SELECT logical_id FROM logical_session WHERE logical_id=?", (key,)).fetchone()
        if r:
            lid = r[0]
        if not lid:
            r = con_l.execute("SELECT logical_id FROM logical_session WHERE UPPER(code)=UPPER(?)", (str(key),)).fetchone()
            if r:
                lid = r[0]
        if not lid:
            lid = _logical_for_sid(con_l, key)
        if not lid:
            # 会话在 workbuddy.db 里存在但尚未建档（例如从未迁移过的新对话）：
            # 允许按会话 ID 即席登记逻辑家族，保证「详情 / 副本与来源」深链总能打开。
            sid_s = str(key or "").strip()
            r2 = None
            if sid_s:
                con_w = _open_workbuddy_ro()
                try:
                    r2 = con_w.execute("SELECT title FROM sessions WHERE id=? AND " + LIVE_SQL, (sid_s,)).fetchone()
                except Exception:
                    r2 = None
                finally:
                    con_w.close()
            if r2 is not None:
                try:
                    con_l.execute("BEGIN IMMEDIATE")
                    lid = _ensure_logical_for_sid(con_l, sid_s, title=(r2[0] or ""))
                    con_l.execute("COMMIT")
                except Exception:
                    with contextlib.suppress(Exception):
                        con_l.execute("ROLLBACK")
                    lid = None
        return lid
    finally:
        con_l.close()


def _passport_ts_ms(value):
    """把 ISO 字符串或秒/毫秒时间戳统一成毫秒 int，无法解析返回 0。"""
    if value is None or value == "":
        return 0
    if isinstance(value, (int, float)):
        return int(value if value > 1e11 else value * 1000)
    s = str(value).strip()
    if not s:
        return 0
    try:
        f = float(s)
        return int(f if f > 1e11 else f * 1000)
    except ValueError:
        pass
    sec = _iso_to_ts(s)
    return int(sec * 1000) if sec else 0


def _passport_seq_prefix_extra(con_l, clone_sid, src_sid, inst_map):
    """只读用缓存 seq_json 比较副本是否比源会话多出内容；返回是否有新增内容（未知为 False）。"""
    try:
        cj = (inst_map.get(clone_sid) or {}).get("seq_json")
        sj = (inst_map.get(src_sid) or {}).get("seq_json")
        if not cj or not sj:
            return False
        ca = json.loads(cj)
        sa = json.loads(sj)
        if not isinstance(ca, list) or not isinstance(sa, list):
            return False
        cp = 0
        for x, y in zip(ca, sa):
            if x != y:
                break
            cp += 1
        return cp < len(ca)
    except Exception:
        return False


def _passport_copy_details(con_l, lid, fam, groups_map, rows_by_sid, uid_map, events):
    """在 passport 内汇总复制记录并给每个成员补来源标签字段（只读、不改任何旧字段含义）。

    返回 copy_records 列表；成员字段直接写到 fam['replicas'] 的 dict 上
    （replica_groups 内的 replicas 与它们共享同一对象引用）。
    """
    inst_map = {}
    icur = con_l.execute("SELECT * FROM instance WHERE logical_id=?", (lid,))
    for row in icur.fetchall():
        d = _row_dict(icur, row)
        inst_map[d["sid"]] = d

    # 每个目标副本最近一次 type='copy' 事件（events 已按时间倒序）
    ev_by_dst = {}
    for e in events or []:
        if e.get("type") != "copy":
            continue
        dst = e.get("dst_sid") or e.get("sid")
        if dst and dst not in ev_by_dst:
            ev_by_dst[dst] = e

    # 批次复制项兜底（无 lineage_event 时使用 op_item/op_batch 真实提交时间）
    op_by_dst = {}
    member_sids = [r.get("sid") for r in fam.get("replicas") or [] if r.get("sid")]
    if member_sids:
        try:
            q = (
                "SELECT it.dst_sid, it.src_sid, it.from_uid, it.to_uid, it.status AS it_status, "
                "b.committed_at, b.created_at, b.status AS b_status "
                "FROM op_item it LEFT JOIN op_batch b ON COALESCE(b.op_id, b.id)=COALESCE(it.op_id, it.id) "
                "WHERE it.action='copy' AND it.dst_sid IN (%s)"
            )
            rows_it = []
            for chunk in _batched(member_sids, 500):
                rows_it.extend(con_l.execute(q % ",".join("?" * len(chunk)), chunk).fetchall())
            for r_it in rows_it:
                it_d = {
                    "dst_sid": r_it[0], "src_sid": r_it[1], "from_uid": r_it[2], "to_uid": r_it[3],
                    "it_status": r_it[4], "committed_at": r_it[5], "created_at": r_it[6], "b_status": r_it[7],
                }
                dst = it_d["dst_sid"]
                if not dst:
                    continue
                if str(it_d.get("b_status") or "") == "rolled_back" and not it_d.get("committed_at"):
                    continue
                ts_cand = _passport_ts_ms(it_d.get("committed_at") or it_d.get("created_at"))
                old = op_by_dst.get(dst)
                if old is None or ts_cand > old["ts"]:
                    op_by_dst[dst] = {"src_sid": it_d.get("src_sid"), "from_uid": it_d.get("from_uid"),
                                      "to_uid": it_d.get("to_uid"), "ts": ts_cand}
        except Exception:
            op_by_dst = {}

    def _uid_label(uid, fallback_label=""):
        lbl = _label_for_uid(uid, uid_map) if uid else ""
        if not lbl or (uid and lbl == str(uid)[:8] and fallback_label):
            lbl = fallback_label or lbl
        return lbl or fallback_label or ""

    clone_records = []
    member_field_updates = {}
    for r in fam.get("replicas") or []:
        sid = r.get("sid")
        if not sid:
            continue
        inst = inst_map.get(sid) or {}
        ev = ev_by_dst.get(sid) or {}
        opd = op_by_dst.get(sid) or {}
        cfs = inst.get("cloned_from_sid") or r.get("cloned_from_sid") or ""
        is_cl = bool(inst.get("is_clone") or r.get("is_clone") or cfs)
        from_sid = str(cfs or ev.get("src_sid") or opd.get("src_sid") or "") if is_cl else ""
        if not from_sid and not is_cl:
            member_field_updates[sid] = {"from_label": "", "copy_note": "原始会话"}
            continue

        src_row = rows_by_sid.get(from_sid) or {}
        src_inst = inst_map.get(from_sid) or {}
        src_uid = (src_row.get("user_id") or src_inst.get("last_uid") or ev.get("from_uid") or opd.get("from_uid") or "")
        from_label = ""
        if ev.get("from_label") and (not ev.get("from_uid") or not src_uid or ev.get("from_uid") == src_uid):
            from_label = str(ev.get("from_label"))
        from_label = from_label or _uid_label(src_uid, "")
        if not from_label and from_sid:
            from_label = "原会话"

        to_uid = str(r.get("uid") or inst.get("last_uid") or ev.get("to_uid") or opd.get("to_uid") or "")
        to_label = r.get("account_label") or ev.get("to_label") or _uid_label(to_uid, "") or "当前账号"

        has_new = _passport_seq_prefix_extra(con_l, sid, from_sid, inst_map) if from_sid else False
        copy_note = "复制自 " + (from_label or "源会话")
        if has_new:
            copy_note += "；复制后有新对话"
        member_field_updates[sid] = {"from_label": from_label, "copy_note": copy_note}

        # 时间与说明：优先 lineage_event 时间 -> op_batch 提交时间 -> 会话创建/入库时间（如实标注推断）
        ts = _passport_ts_ms(ev.get("at"))
        inferred = False
        if not ts and opd.get("ts"):
            ts = int(opd["ts"])
        if not ts:
            inferred = True
            raw_cre = (rows_by_sid.get(sid) or {}).get("created_at") or inst.get("updated_at") or 0
            ts = _passport_ts_ms(raw_cre)

        note = "从「%s」复制而来" % (from_label or "源会话")
        if has_new:
            note += "；复制后新增内容（已与原会话分叉）"
        if inferred:
            note += "（无精确复制事件时间，按会话创建/入库时间估算来源）"
        clone_records.append({
            "sid": sid,
            "from_sid": from_sid or "",
            "from_label": from_label or "源会话",
            "to_label": to_label,
            "to_uid": to_uid,
            "ts": int(ts or 0),
            "ts_text": fmt_ms(ts),
            "note": note,
        })

    # 应用新增成员字段到 fam['replicas'] 与 replica_groups 内所有成员对象（只增不改旧键）
    all_rep_dicts = list(fam.get("replicas") or [])
    for g in (groups_map or {}).values():
        all_rep_dicts.extend(g.get("replicas") or [])
    seen_ids = set()
    for r in all_rep_dicts:
        if id(r) in seen_ids:
            continue
        seen_ids.add(id(r))
        sid = r.get("sid")
        upd = member_field_updates.get(sid)
        if upd:
            for k, v in upd.items():
                r[k] = v
            if "cloned_from_sid" not in r:
                r["cloned_from_sid"] = (inst_map.get(sid) or {}).get("cloned_from_sid")

    clone_records.sort(key=lambda x: (-(x.get("ts") or 0), x.get("sid") or ""))
    return clone_records[:20]


def passport(key):
    lid = _resolve_logical_key(key)
    if not lid:
        _raise("FAMILY_NOT_FOUND", "未找到对应的血缘家族：%s" % str(key)[:60])
    con_l = _open_lineage(True)
    try:
        cur = con_l.execute("SELECT * FROM logical_session WHERE logical_id=?", (lid,))
        ls_row = _row_dict(cur, cur.fetchone())
        uid_map, _ = _accounts_info()
        con_w = _open_workbuddy_ro()
        try:
            cur_w = con_w.execute(
                "SELECT * FROM sessions WHERE (transport='local' OR transport='cloud' OR transport IS NULL) AND " + LIVE_SQL
            )
            rows_by_sid = {r["id"]: r for r in (_row_dict(cur_w, x) for x in cur_w.fetchall())}
            space_map = _space_map(con_w)
        finally:
            con_w.close()
        fam = _family_obj(con_l, ls_row, rows_by_sid, uid_map, space_map, {}, include_cloud=True)
        local_reps = [r for r in fam["replicas"] if r["transport"] == "local"]
        all_family_sids = set(fam_s for fam_s in _family_sids(con_l, lid)) | {r["sid"] for r in fam["replicas"]}

        groups_map = collections.OrderedDict()
        for r in fam["replicas"]:
            if r["transport"] == "cloud":
                gk = "cloud"
                kind = "cloud"
                label = "云端会话"
            elif not r["content_hash"]:
                gk = "unhashed:" + r["sid"]
                kind = "unhashed"
                label = "指纹待扫描"
            else:
                gk = "hash:" + r["content_hash"]
                same_n = sum(1 for x in local_reps if x["content_hash"] == r["content_hash"])
                kind = "identical" if same_n > 1 else "single"
                label = ("内容完全一致 ×%d" % same_n) if kind == "identical" else "独立版本 / 分支"
            if gk not in groups_map:
                groups_map[gk] = {"key": gk, "kind": kind, "label": label,
                                  "content_hash": r["content_hash"], "count": 0, "replicas": []}
            groups_map[gk]["replicas"].append(r)
            groups_map[gk]["count"] = len(groups_map[gk]["replicas"])

        seqs = {}
        for r in local_reps[:10]:
            p = _find_jsonl(r["sid"], (rows_by_sid.get(r["sid"]) or {}).get("cwd"))
            _ch, sq, _info = _fingerprint_file(p, all_family_sids, with_raw=False)
            seqs[r["sid"]] = sq
        pair_states = []
        reps10 = local_reps[:10]
        for i in range(len(reps10)):
            for j in range(i + 1, len(reps10)):
                a, b = reps10[i]["sid"], reps10[j]["sid"]
                st, ahead, cp, la, rb, _ = _pair_state(seqs.get(a), seqs.get(b))
                pair_states.append({
                    "a": a, "b": b, "state": st, "label": STATE_LABELS.get(st, st),
                    "common_prefix": cp, "left_only": la, "right_only": rb, "ahead_side": ahead,
                })

        ev_cur = con_l.execute(
            "SELECT * FROM lineage_event WHERE logical_id=? ORDER BY COALESCE(at,'') DESC, id DESC LIMIT 300", (lid,)
        )
        events = []
        for r_ev in ev_cur.fetchall():
            e = _row_dict(ev_cur, r_ev)
            events.append({
                "id": e.get("id"), "at": e.get("at"), "type": e.get("type"),
                "type_label": EVENT_LABELS.get(e.get("type"), e.get("type")),
                "from_uid": e.get("from_uid"), "from_label": e.get("from_label") or _label_for_uid(e.get("from_uid"), uid_map),
                "to_uid": e.get("to_uid"), "to_label": e.get("to_label") or _label_for_uid(e.get("to_uid"), uid_map),
                "sid": e.get("sid"), "src_sid": e.get("src_sid"), "dst_sid": e.get("dst_sid"),
                "confidence": e.get("confidence"), "confidence_label": CONFIDENCE_LABELS.get(e.get("confidence"), e.get("confidence")),
                "ref": e.get("ref"), "op_id": e.get("op_id"), "description": e.get("description"),
            })
        copy_records = []
        with contextlib.suppress(Exception):
            copy_records = _passport_copy_details(
                con_l, lid, fam, groups_map, rows_by_sid, uid_map, events
            )
        op_ids = [e["op_id"] for e in events if e.get("op_id")]
        batches = []
        if op_ids:
            brows = []
            for chunk in _batched(list(set(op_ids)), 500):
                ph = ",".join("?" * len(chunk))
                brows.extend(con_l.execute(
                    "SELECT op_id, id, kind, mode, status, status_label, created_at, from_uid, to_uid FROM op_batch "
                    "WHERE COALESCE(op_id, id) IN (%s)" % ph, chunk
                ).fetchall())
            for br in brows:
                batches.append({
                    "op_id": br[0] or br[1], "kind": br[2], "mode": br[3], "status": br[4],
                    "status_label": br[5], "created_at": br[6], "from_uid": br[7], "to_uid": br[8],
                })
    finally:
        con_l.close()
    notes = []
    if fam["has_divergence"]:
        notes.append("家族内存在不同内容版本或分叉，移动/覆盖前请先使用差异对比。")
    if fam["same_title_count"] > 1:
        notes.append("库中存在同名但不同来源（不同血缘）的会话，不会自动合并。")
    return {"ok": True, "family": fam, "replica_groups": list(groups_map.values()),
            "pair_states": pair_states, "events": events, "batches": batches, "notes": notes,
            "copy_records": copy_records}


def diff(a_sid, b_sid):
    con_w = _open_workbuddy_ro()
    try:
        rows = {}
        for s in (a_sid, b_sid):
            cur = con_w.execute("SELECT * FROM sessions WHERE id=?", (s,))
            rows[s] = _row_dict(cur, cur.fetchone())
    finally:
        con_w.close()
    if not rows[a_sid] or not rows[b_sid]:
        _raise("SESSION_NOT_FOUND", "对比会话不存在")

    con_l = _open_lineage_ro()
    try:
        la = _logical_for_sid(con_l, a_sid)
        lb = _logical_for_sid(con_l, b_sid)
        mask = _family_sids(con_l, la) | _family_sids(con_l, lb) | {a_sid, b_sid}
        ha, sa, ia = _fingerprint_file(_find_jsonl(a_sid, rows[a_sid].get("cwd")), mask, with_raw=True)
        hb, sb, ib = _fingerprint_file(_find_jsonl(b_sid, rows[b_sid].get("cwd")), mask, with_raw=True)
    finally:
        con_l.close()

    uid_map, _ = _accounts_info()

    def _side(sid, row, ch, seq, info):
        return {
            "sid": sid, "title": _display_title(row), "uid": row.get("user_id"),
            "account_label": _label_for_uid(row.get("user_id"), uid_map),
            "hash": ch, "hash_short": (ch or "")[:10],
            "entries": len(seq or []), "messages": info.get("messages", 0),
            "updated_text": fmt_ms(row.get("updated_at")),
        }

    # 用规范化前缀位置对齐原始行索引（跳过 origin/空行），保证切片起点准确。
    def _raw_offset_for_norm(raw_lines, norm_index, other_seq, forward=True):
        cnt = 0
        for idx, ln in enumerate(raw_lines or []):
            if is_origin_line(ln) or not ln.strip():
                continue
            if cnt >= norm_index:
                return idx
            cnt += 1
        return len(raw_lines or [])

    state, ahead, cp, la_only, rb_only, _ = _pair_state(sa, sb)
    if la != lb and state != "Unknown":
        state, ahead = "Unknown", None
        la_only, rb_only = len(sa or []), len(sb or [])

    common_samples = []
    if sa is not None and sb is not None:
        shown = 0
        norm_lim = cp if state != "Unknown" else min(len(sa), len(sb))
        raw_lim = _raw_offset_for_norm(ia.get("raw_lines"), norm_lim, sb)
        for ln in (ia.get("raw_lines") or [])[:raw_lim]:
            if shown >= 6:
                break
            mi = _line_message_info(ln)
            if mi and mi.get("text"):
                common_samples.append(mi)
                shown += 1

    def _unique_msgs(raw_lines, start_idx):
        out = []
        for ln in (raw_lines or [])[start_idx:]:
            mi = _line_message_info(ln)
            if mi and mi.get("text"):
                out.append(mi)
                if len(out) >= 8:
                    break
        return out

    a_start = _raw_offset_for_norm(ia.get("raw_lines"), cp if state != "Unknown" else 0, sb)
    b_start = _raw_offset_for_norm(ib.get("raw_lines"), cp if state != "Unknown" else 0, sa)
    a_unique = _unique_msgs(ia.get("raw_lines"), a_start)
    b_unique = _unique_msgs(ib.get("raw_lines"), b_start)
    can_ff = state in ("FastForward", "Ahead") and bool(ahead)
    summary_text = {
        "Identical": "两个副本规范化内容完全一致，无需同步。",
        "FastForward": "左侧副本可直接快进追上右侧领先副本（右侧 %d 行独有）。" % rb_only,
        "Ahead": "左侧副本领先右侧（左侧 %d 行独有），可将右侧快进到左侧。" % la_only,
        "Diverge": "两个副本已双向分叉：各有独有内容，禁止自动覆盖，请复制并存或人工处理。",
        "Unknown": "两个会话不属于同一血缘家族或转录文件缺失/不可解析，禁止自动覆盖。",
    }[state]
    return {
        "ok": True, "a": _side(a_sid, rows[a_sid], ha, sa, ia), "b": _side(b_sid, rows[b_sid], hb, sb, ib),
        "state": state, "state_label": STATE_LABELS[state], "ahead_side": ahead,
        "can_fast_forward": bool(can_ff), "common_prefix": cp, "common_samples": common_samples,
        "a_unique": a_unique, "b_unique": b_unique, "summary_text": summary_text,
    }


def _fallback_transcript_brief(path, max_chars=160):
    """无宿主钩子时的轻量消息计数与首条用户提问预览。"""
    user_msgs = 0
    assistant_msgs = 0
    first_user = ""
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                if '"message"' not in line:
                    continue
                try:
                    obj = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(obj, dict) or obj.get("type") != "message":
                    continue
                role = obj.get("role")
                if role == "user":
                    user_msgs += 1
                elif role == "assistant":
                    assistant_msgs += 1
                else:
                    continue
                if role == "user" and not first_user:
                    content = obj.get("content")
                    txt = ""
                    if isinstance(content, str):
                        txt = content
                    elif isinstance(content, list):
                        parts = []
                        for part in content:
                            if isinstance(part, dict) and isinstance(part.get("text"), str):
                                parts.append(part["text"])
                            elif isinstance(part, str):
                                parts.append(part)
                        txt = " ".join(parts)
                    txt = re.sub(r"\s+", " ", txt).strip()
                    if txt:
                        first_user = txt[:max_chars]
    except OSError:
        pass
    return {"messages": user_msgs + assistant_msgs, "preview": first_user}


def candidates(uid):
    if not uid:
        return {"ok": True, "uid": uid, "sessions": [], "local_count": 0, "cloud_count": 0}
    con_l = _open_lineage(True)
    try:
        with contextlib.suppress(Exception):
            _reconcile(con_l)
    finally:
        con_l.close()
    con_w = _open_workbuddy_ro()
    try:
        cur = con_w.execute(
            "SELECT * FROM sessions WHERE user_id=? AND (transport='local' OR transport='cloud' OR transport IS NULL) "
            "AND " + LIVE_SQL, (uid,)
        )
        rows = [_row_dict(cur, r) for r in cur.fetchall()]
        space_map = _space_map(con_w)
    finally:
        con_w.close()
    rows.sort(key=lambda r: (0 if (r.get("transport") or "local") == "local" else 1, -(r.get("updated_at") or 0)))
    sids = [r["id"] for r in rows]
    edge_map = _edge_mapping_info(sids)
    con_l = _open_lineage(True)
    try:
        inst_map = {}
        icur = con_l.execute("SELECT * FROM instance")
        for x in icur.fetchall():
            d = _row_dict(icur, x)
            inst_map[d["sid"]] = d
        fam_cache = {}
        title_lid_counts = collections.Counter()
        ls_map = {}
        ls_cur = con_l.execute("SELECT * FROM logical_session")
        for x in ls_cur.fetchall():
            d = _row_dict(ls_cur, x)
            ls_map[d["logical_id"]] = d
        # groups 关联：解析 member_sids 直接命中或 logical 命中。
        # groups 关联：解析 member_sids 直接命中或 logical 命中。
        gcur = con_l.execute("SELECT group_id, name, member_sids_json, enabled FROM tool_group")
        raw_groups = [_row_dict(gcur, x) for x in gcur.fetchall()]
        member_lids_by_group = {}
        for g in raw_groups:
            lids_g = set()
            for msid in _loads(g.get("member_sids_json"), []):
                ml = _logical_for_sid(con_l, msid)
                if ml:
                    lids_g.add(ml)
            member_lids_by_group[g["group_id"]] = lids_g

        # 全量存活 local 会话按 logical 统计（一次查询）。
        conw2 = _open_workbuddy_ro()
        try:
            all_local_rows = conw2.execute(
                "SELECT id, title FROM sessions WHERE (transport='local' OR transport IS NULL) AND " + LIVE_SQL
            ).fetchall()
        finally:
            conw2.close()
        local_cnt_by_lid = collections.Counter()
        hashes_by_lid = collections.defaultdict(list)
        titles_lid = collections.defaultdict(set)
        for lsid, ltitle in all_local_rows:
            ll = _logical_for_sid(con_l, lsid)
            if ll:
                local_cnt_by_lid[ll] += 1
                ih = inst_map.get(lsid, {}).get("content_hash")
                if ih:
                    hashes_by_lid[ll].append(ih)
                if ltitle:
                    titles_lid[ll].add(ltitle)

        title_to_lids = collections.defaultdict(set)
        for t_v, lg_v in con_l.execute(
            "SELECT title, logical_id FROM instance WHERE title IS NOT NULL AND title<>'' AND logical_id IS NOT NULL "
            "GROUP BY title, logical_id"
        ).fetchall():
            title_to_lids[t_v].add(lg_v)

        ev_label_cache = {}

        def _origin_hist(sid, is_clone):
            if sid in ev_label_cache:
                return ev_label_cache[sid]
            r = con_l.execute(
                "SELECT type, from_label, from_uid FROM lineage_event WHERE (sid=? OR dst_sid=?) "
                "AND type IN ('copy','move') ORDER BY id ASC LIMIT 1", (sid, sid)
            ).fetchone()
            txt = ""
            if r and r[0] == "copy":
                fl = r[1] or _label_for_uid(r[2])
                txt = "原属 %s · 复制而来" % fl
            elif r and r[0] == "move" and (not is_clone):
                fl = r[1] or _label_for_uid(r[2])
                txt = "由 %s 迁入" % fl
            ev_label_cache[sid] = txt
            return txt

        out = []
        brief_updates = []
        brief_fn = _HOOKS.get("transcript_brief") or _fallback_transcript_brief
        for idx, r in enumerate(rows, 1):
            sid = r["id"]
            tr = r.get("transport") or "local"
            inst = dict(inst_map.get(sid) or {})
            lid = inst.get("logical_id") or _logical_for_sid(con_l, sid)
            ls = ls_map.get(lid) or {}
            conf = ls.get("origin_confidence") or "unknown"
            h = inst.get("content_hash") if tr == "local" else None
            cnts = collections.Counter(hashes_by_lid.get(lid) or [])
            rc = local_cnt_by_lid.get(lid, 1 if tr == "local" else 0)
            same_t = len(titles_lid.get(lid) or [])  # 简化同标题口径：另用 family title 数
            tstr = r.get("title") or ""
            st_same = len(title_to_lids.get(tstr, ()) - ({lid} if lid else set())) if tstr else 0
            fam_brief = {
                "replica_count": rc,
                "version_count": (len(cnts) or 1) if rc else 0,
                "max_identical": max(list(cnts.values()) + [1]) if rc else 0,
                "has_divergence": len(cnts) > 1,
                "has_duplicates": any(v > 1 for v in cnts.values()),
                "same_title_count": st_same,
            }
            chans = edge_map.get(sid, [])
            gnames = []
            for g in raw_groups:
                if not g.get("enabled"):
                    continue
                msids = _loads(g.get("member_sids_json"), [])
                if sid in msids or (lid and lid in member_lids_by_group.get(g["group_id"], set())):
                    gnames.append({"group_id": g["group_id"], "name": g["name"]})
            fpath = _find_jsonl(sid, r.get("cwd")) if tr == "local" else None
            msg_n = inst.get("messages") or 0 if tr == "local" else 0
            preview = inst.get("first_preview") or "" if tr == "local" else ""
            # 仅在预览缓存缺失时补齐首屏消息数/预览，只写 messages 与 first_preview，
            # 绝不覆盖 file_mtime/file_size（这两列由指纹扫描维护，用于 content_hash 新鲜度判断）。
            if tr == "local" and fpath and os.path.isfile(fpath):
                try:
                    st_f = os.stat(fpath)
                    if not preview or (not msg_n and st_f.st_size > 0):
                        b = brief_fn(fpath) or {}
                        msg_n = b.get("messages") if b.get("messages") is not None else msg_n
                        preview = b.get("preview") or preview
                        brief_updates.append((msg_n, preview, sid))
                except Exception:
                    pass
            out.append({
                "index": idx, "id": sid, "title": _display_title(r), "custom_title": r.get("custom_title"),
                "updated_at": r.get("updated_at"), "updated": fmt_ms(r.get("updated_at")),
                "created": fmt_ms(r.get("created_at")), "cwd": r.get("cwd"),
                "space": (space_map.get(r.get("space_id")) or {}).get("name") or "", "space_id": r.get("space_id"),
                "has_transcript": bool(fpath and os.path.isfile(fpath)), "uid": r.get("user_id"),
                "transport": tr, "messages": msg_n,
                "user_messages": 0, "assistant_messages": 0, "preview": preview,
                "logical_id": lid, "code": ls.get("code") or "", "family_code": ls.get("code") or "",
                "origin_confidence": conf, "origin_confidence_label": CONFIDENCE_LABELS.get(conf, conf),
                "is_clone": int(inst.get("is_clone") or 0) if tr == "local" else 0,
                "cloned_from_sid": inst.get("cloned_from_sid"), "hash": h, "hash_short": (h or "")[:10],
                "family": fam_brief, "groups": gnames, "origin_history_label": _origin_hist(sid, inst.get("is_clone")),
                "edge_mapped": bool(chans), "edge_channels": chans,
            })
        if brief_updates:
            try:
                con_l.execute("BEGIN IMMEDIATE")
                con_l.executemany(
                    "UPDATE instance SET messages=?, first_preview=? WHERE sid=?",
                    brief_updates,
                )
                con_l.execute("COMMIT")
            except Exception:
                with contextlib.suppress(Exception):
                    con_l.execute("ROLLBACK")
    finally:
        con_l.close()
    local_n = sum(1 for r in out if r["transport"] == "local")
    cloud_n = sum(1 for r in out if r["transport"] == "cloud")
    return {"ok": True, "uid": uid, "sessions": out, "local_count": local_n, "cloud_count": cloud_n}


# ---------------------------------------------------------------------------
# 克隆与空间辅助
# ---------------------------------------------------------------------------

def _origin_marker_line(src_sid, logical_id):
    return json.dumps({
        "type": "toolbox-origin",
        "timestamp": now_ms(),
        "toolboxOrigin": {"version": 1, "copied_from": src_sid, "logical_id": logical_id},
    }, ensure_ascii=False, separators=(",", ":"))


def _write_clone_jsonl(src_path, dst_path, src_sid, new_sid, logical_id):
    """流式克隆：全部继承行先做边界 src_sid 替换按原序写出，最后追加 toolbox-origin 标记。

    标记位于继承历史末尾：标记前为继承历史（不计新用量），标记后为用户新追加消息（计新用量）。
    """
    ensure_dir(os.path.dirname(dst_path) or ".")
    with open(_win_lp(src_path), "rb") as f_in, open(_win_lp(dst_path), "w", encoding="utf-8", newline="\n") as f_out:
        for bline in f_in:
            line = bline.decode("utf-8", errors="surrogateescape").rstrip("\r\n")
            if not line.strip():
                continue
            out_line = _boundary_replace(line, src_sid, new_sid)
            f_out.write(out_line + "\n")
        # 继承行已逐行带 \n，直接写紧凑标记行 + \n（即使源文件末尾原本无换行也已补齐）。
        f_out.write(_origin_marker_line(src_sid, logical_id) + "\n")
        f_out.flush()
        try:
            os.fsync(f_out.fileno())
        except OSError:
            pass


def _move_path(src, dst):
    """优先用带长路径前缀的 os.rename（同卷原子移动），跨卷或失败回退原生 shutil.move。"""
    try:
        os.rename(_win_lp(src), _win_lp(dst))
    except OSError:
        shutil.move(_win_lp(src), _win_lp(dst))


def _rmtree_lp(path):
    if path:
        shutil.rmtree(_win_lp(path), ignore_errors=True)


def _move_to_recycle(src_path, subdir=""):
    """把文件/目录移动到 data_dir()/recycle/... 下（同名加序号，绝不硬删）。"""
    if not src_path or not os.path.exists(_win_lp(src_path)):
        return None
    base = os.path.join(data_dir(), "recycle", subdir) if subdir else os.path.join(data_dir(), "recycle")
    ensure_dir(base)
    name = os.path.basename(src_path.rstrip("\\/")) or ("item-" + uuid.uuid4().hex[:6])
    dst = os.path.join(base, name)
    if os.path.exists(_win_lp(dst)):
        stem, ext = os.path.splitext(name)
        n = 1
        while os.path.exists(_win_lp(os.path.join(base, "%s-%d%s" % (stem, n, ext)))):
            n += 1
        dst = os.path.join(base, "%s-%d%s" % (stem, n, ext))
    try:
        _move_path(src_path, dst)
        return dst
    except Exception:  # noqa: BLE001
        return None


def _space_row_for(con_w, space_id):
    if not space_id or "spaces" not in _tables(con_w):
        return None
    cur = con_w.execute("SELECT * FROM spaces WHERE id=?", (space_id,))
    return _row_dict(cur, cur.fetchone())


def _norm_space_path(p):
    """规范化 Space 工作区路径用于比对：统一 \\ -> /、去尾部 /、casefold 小写。"""
    if not p or not isinstance(p, str):
        return ""
    s = p.strip().replace("\\", "/")
    while len(s) > 1 and s.endswith("/"):
        s = s[:-1]
    return s.casefold()


def _space_id_live_for_user(con_w, space_id, uid):
    """校验 space_id 在 spaces 表存在、归属 uid 且未删除（防跨账号孤儿 space_id）。"""
    if not space_id or not uid or "spaces" not in _tables(con_w):
        return False
    r = con_w.execute("SELECT user_id, deleted_at FROM spaces WHERE id=?", (space_id,)).fetchone()
    if not r or r[0] != uid:
        return False
    return r[1] in (None, -1, "-1", "")


def _find_target_space_by_name(con_w, to_uid, name=None, src_space_row=None, src_paths=None):
    """查找目标账号下的有效 Space：优先按规范化工作区路径匹配，找不到再回退同名匹配。

    保持原 (con_w, to_uid, name) 位置参数调用兼容。
    """
    if not to_uid or "spaces" not in _tables(con_w):
        return None
    src_norms = set()
    raw_paths = []
    if src_paths:
        raw_paths.extend([src_paths] if isinstance(src_paths, str) else list(src_paths))
    if src_space_row:
        raw_paths.extend([src_space_row.get("primary_folder_path"), src_space_row.get("create_folder_path")])
        sf_id = src_space_row.get("id")
        if sf_id and "space_folders" in _tables(con_w):
            try:
                raw_paths.extend(
                    r[0] for r in con_w.execute("SELECT path FROM space_folders WHERE space_id=?", (sf_id,)).fetchall()
                )
            except sqlite3.Error:
                pass
    for p in raw_paths:
        np = _norm_space_path(p)
        if np:
            src_norms.add(np)

    if src_norms:
        cur = con_w.execute(
            "SELECT id, primary_folder_path, create_folder_path FROM spaces WHERE user_id=? AND " + SPACE_LIVE_SQL
            + " ORDER BY updated_at DESC",
            (to_uid,),
        )
        cand = cur.fetchall()
        # 第一轮：优先 primary_folder_path 精确规范化相等，其次 create_folder_path。
        for col_idx in (1, 2):
            for row in cand:
                if _norm_space_path(row[col_idx]) in src_norms and _norm_space_path(row[col_idx]):
                    return row[0]
        # 第二轮：目标 Space 的 space_folders.path 规范化相等。
        if cand and "space_folders" in _tables(con_w):
            cand_ids = [r[0] for r in cand]
            folder_hit = set()
            try:
                for chunk in _batched(cand_ids, 500):
                    ph = ",".join("?" * len(chunk))
                    for sid_f, pth in con_w.execute(
                        "SELECT space_id, path FROM space_folders WHERE space_id IN (%s)" % ph, chunk
                    ).fetchall():
                        if _norm_space_path(pth) in src_norms:
                            folder_hit.add(sid_f)
            except sqlite3.Error:
                folder_hit = set()
            for row in cand:
                if row[0] in folder_hit:
                    return row[0]

    if not name:
        return None
    r = con_w.execute(
        "SELECT id FROM spaces WHERE user_id=? AND name=? AND " + SPACE_LIVE_SQL + " ORDER BY updated_at DESC LIMIT 1",
        (to_uid, name),
    ).fetchone()
    return r[0] if r else None


def _map_space_id(con_w, to_uid, src_space_id, src_space_row=None):
    if not src_space_id or "spaces" not in _tables(con_w):
        return None
    srow = src_space_row if src_space_row is not None else _space_row_for(con_w, src_space_id)
    if _space_id_live_for_user(con_w, src_space_id, to_uid):
        return src_space_id
    name = srow.get("name") if srow else None
    mapped = _find_target_space_by_name(con_w, to_uid, name, src_space_row=srow)
    if mapped and _space_id_live_for_user(con_w, mapped, to_uid):
        return mapped
    return None


def _ensure_valid_space_for_target(con_w, to_uid, mapped_sp, src_space_row=None):
    """写库前兜底：确保 space_id 属于目标 user_id 且有效；否则重映射，仍失败置 NULL。"""
    if not mapped_sp:
        return None
    if _space_id_live_for_user(con_w, mapped_sp, to_uid):
        return mapped_sp
    if src_space_row:
        remapped = _find_target_space_by_name(
            con_w, to_uid, src_space_row.get("name"), src_space_row=src_space_row
        )
        if remapped and _space_id_live_for_user(con_w, remapped, to_uid):
            return remapped
    return None


def _create_space_for_copy(con_w, to_uid, src_space_row, now_ms_val):
    if "spaces" not in _tables(con_w) or not src_space_row or not src_space_row.get("name"):
        return None, None
    cols = _cols(con_w, "spaces")
    new_id = str(uuid.uuid4())
    vals = {c: None for c in cols}
    for k, v in src_space_row.items():
        if k in vals:
            vals[k] = v
    vals.update({
        "id": new_id, "user_id": to_uid, "name": src_space_row.get("name"),
        "deleted_at": -1, "transport": "local",
    })
    if "created_at" in vals and not vals.get("created_at"):
        vals["created_at"] = now_ms_val
    elif "created_at" in vals:
        vals["created_at"] = now_ms_val
    if "updated_at" in vals:
        vals["updated_at"] = now_ms_val
    if "last_activity_at" in vals:
        vals["last_activity_at"] = now_ms_val
    if "source_kind" in vals and vals.get("source_kind") in (None, "", "seed"):
        # seed 或空 source_kind 统一写 'user'：避免客户端 isSeedEmptyShell 规则把新 Space 当空 seed 壳隐藏。
        vals["source_kind"] = "user"
    con_w.execute(
        "INSERT INTO spaces(%s) VALUES (%s)" % (",".join(cols), ",".join("?" * len(cols))),
        [vals[c] for c in cols],
    )
    copied_folders = 0
    if "space_folders" in _tables(con_w):
        fcols = _cols(con_w, "space_folders")
        scur = con_w.execute("SELECT * FROM space_folders WHERE space_id=?", (src_space_row["id"],))
        for r in scur.fetchall():
            fd = _row_dict(scur, r)
            fd["space_id"] = new_id
            con_w.execute(
                "INSERT OR IGNORE INTO space_folders(%s) VALUES (%s)" % (",".join(fcols), ",".join("?" * len(fcols))),
                [fd.get(c) for c in fcols],
            )
            copied_folders += 1
        # 源 space_folders 为空但主目录/创建目录非空时补写一行关联，防止新 Space 缺少工作目录被判空壳。
        have_cnt = con_w.execute("SELECT COUNT(*) FROM space_folders WHERE space_id=?", (new_id,)).fetchone()[0]
        if not have_cnt:
            folder_p = src_space_row.get("primary_folder_path") or src_space_row.get("create_folder_path")
            if folder_p:
                con_w.execute(
                    "INSERT OR IGNORE INTO space_folders (space_id, path, sort_order, type) VALUES (?, ?, 0, 'local')",
                    (new_id, folder_p),
                )
                copied_folders = 1
    return new_id, {"id": new_id, "space_id": new_id, "name": src_space_row.get("name"),
                    "source_space": src_space_row.get("id"), "folders": copied_folders}


def _space_plan_apply_local(con_w, src_uid, to_uid, selected, membership, now_ms_val):
    has_folders = "space_folders" in _tables(con_w)
    moved, merged, skipped = [], [], []
    for sp_id, member_ids in (membership or {}).items():
        if not member_ids or any(x not in selected for x in member_ids):
            skipped.append(sp_id)
            continue
        srow = con_w.execute("SELECT id, name, deleted_at FROM spaces WHERE id=? AND user_id=?", (sp_id, src_uid)).fetchone()
        if not srow:
            continue
        same = con_w.execute(
            "SELECT id FROM spaces WHERE user_id=? AND name=? AND " + SPACE_LIVE_SQL + " LIMIT 1",
            (to_uid, srow[1]),
        ).fetchone() if srow[1] is not None else None
        if same:
            tid = same[0]
            folders_before, target_paths = [], []
            if has_folders:
                folders_before = [list(r) for r in con_w.execute(
                    "SELECT path, sort_order, type, display_name FROM space_folders WHERE space_id=?", (sp_id,)
                ).fetchall()]
                target_paths = [r[0] for r in con_w.execute(
                    "SELECT path FROM space_folders WHERE space_id=?", (tid,)
                ).fetchall()]
                for path, _so, _ft, _dn in folders_before:
                    if path in target_paths:
                        con_w.execute("DELETE FROM space_folders WHERE space_id=? AND path=?", (sp_id, path))
                    else:
                        con_w.execute("UPDATE space_folders SET space_id=? WHERE space_id=? AND path=?", (tid, sp_id, path))
            con_w.execute("UPDATE sessions SET space_id=? WHERE space_id=? AND user_id=?", (tid, sp_id, to_uid))
            con_w.execute("UPDATE spaces SET deleted_at=?, updated_at=? WHERE id=?", (now_ms_val, now_ms_val, sp_id))
            merged.append({
                "source_space": sp_id, "target_space": tid, "name": srow[1] or "",
                "session_ids": member_ids, "folders_before": folders_before,
                "target_paths_before": target_paths, "deleted_at_before": srow[2],
            })
        else:
            con_w.execute("UPDATE spaces SET user_id=?, updated_at=? WHERE id=? AND user_id=?",
                          (to_uid, now_ms_val, sp_id, src_uid))
            moved.append(sp_id)
    return moved, merged, skipped


# ---------------------------------------------------------------------------
# 预检 planner（precheck 与 execute_transfer 共用）
# ---------------------------------------------------------------------------

def _group_candidate_sids(group_ids, con_l):
    if not group_ids:
        return []
    out = []
    uid_map, active_uid = _accounts_info()
    try:
        grows = []
        for chunk in _batched(group_ids, 500):
            ph = ",".join("?" * len(chunk))
            cur = con_l.execute("SELECT * FROM tool_group WHERE group_id IN (%s)" % ph, chunk)
            grows.extend(_row_dict(cur, r) for r in cur.fetchall())
    except sqlite3.Error:
        return []
    if not grows:
        return []
    con_w = _open_workbuddy_ro()
    try:
        dataset = _load_local_dataset(con_l, con_w)
    finally:
        con_w.close()
    for g in grows:
        gd = _group_row_to_dict(g)
        for e in _resolve_group_entries(con_l, gd, dataset, uid_map, active_uid):
            out.append(e["sid"])
    return _uniq(out)


def _resolve_target_info(spec):
    uid_map, _ = _accounts_info()
    to_uid = spec.get("to_uid")
    to_name = spec.get("to_name") or ""
    to_name_in = spec.get("to")
    if not to_uid and to_name_in and to_name_in not in ("current", "client"):
        # 优先注册表按名字查找（不要求解密快照）。
        entry = None
        if _HOOKS.get("find_entry") and _HOOKS.get("load_registry"):
            try:
                entry = _HOOKS["find_entry"](_HOOKS["load_registry"](), to_name_in)
            except Exception:
                entry = None
        if entry and entry.get("uid"):
            to_uid = entry["uid"]
            to_name = to_name or entry.get("name") or to_name_in
        else:
            for u, meta in uid_map.items():
                if (meta.get("name") or meta.get("label") or "").casefold() == str(to_name_in).casefold():
                    to_uid = u
                    to_name = to_name or meta.get("name") or str(to_name_in)
                    break
            if not to_uid and _HOOKS.get("resolve_account"):
                try:
                    ctx = _HOOKS["resolve_account"](to_name_in)
                    if isinstance(ctx, dict):
                        to_uid = ctx.get("uid")
                        to_name = to_name or ctx.get("name") or str(to_name_in)
                except Exception:
                    pass
    if to_uid:
        to_uid = str(to_uid)
        if not to_name:
            to_name = uid_map.get(to_uid, {}).get("name") or to_uid[:8]
    to_label = uid_map.get(to_uid, {}).get("label") if to_uid in uid_map else (to_name or (str(to_uid)[:8] if to_uid else ""))
    return to_uid, to_label or "", to_name or ""


def _test_db_lock():
    con = None
    try:
        con = sqlite3.connect(db_file(), timeout=1.2, isolation_level=None)
        con.execute("PRAGMA busy_timeout=1200")
        con.execute("BEGIN IMMEDIATE")
        con.execute("ROLLBACK")
        return True, ""
    except Exception as e:
        try:
            if con is not None:
                con.execute("ROLLBACK")
        except Exception:
            pass
        return False, str(e)
    finally:
        if con is not None:
            con.close()


def _build_plan(spec, compute_gates=True, persist=True):
    """迁移规划器；persist=False（预检/预览路径）不写 family_alias/logical_session/指纹缓存，也不实测抢 workbuddy.db 写锁。"""
    spec = spec or {}
    mode = spec.get("mode") or "copy"
    if mode not in ("copy", "move"):
        mode = "copy"
    extras = dict(DEFAULT_EXTRAS)
    for k, v in (spec.get("extras") or {}).items():
        if k in extras:
            extras[k] = bool(v)
    confirm_mapping = bool(spec.get("confirm_mapping_move", False))
    item_modes = spec.get("item_modes") or {}
    item_actions = spec.get("item_actions") or {}
    item_extras = spec.get("item_extras") or {}
    item_group_names = spec.get("item_group_names") or {}
    decisions = dict(spec.get("decisions") or {})
    uid_map, _ = _accounts_info()
    from_uid = spec.get("from_uid") or _current_uid_safe()
    to_uid, to_label, to_name = _resolve_target_info(spec)

    con_w = _open_workbuddy_ro()
    try:
        selected_ids = []
        if spec.get("all") is True:
            rows = con_w.execute(
                "SELECT id FROM sessions WHERE user_id=? AND (transport='local' OR transport IS NULL) AND " + LIVE_SQL
                + " ORDER BY updated_at DESC",
                (from_uid,),
            ).fetchall()
            selected_ids.extend(r[0] for r in rows)
        else:
            raw_ids = spec.get("ids")
            if isinstance(raw_ids, str):
                raw_ids = [x.strip() for x in raw_ids.split(",") if x.strip()]
            selected_ids.extend(raw_ids or [])
        if spec.get("group_ids"):
            con_lg = _open_lineage(True) if persist else _open_lineage_ro()
            try:
                selected_ids.extend(_group_candidate_sids(spec.get("group_ids"), con_lg))
            finally:
                con_lg.close()
        selected_ids = _uniq([str(s) for s in selected_ids if s])

        rows_by_id = {}
        for chunk in _batched(selected_ids, 500):
            ph = ",".join("?" * len(chunk))
            cur = con_w.execute("SELECT * FROM sessions WHERE id IN (%s)" % ph, chunk)
            for r in cur.fetchall():
                d = _row_dict(cur, r)
                rows_by_id[d["id"]] = d
        target_local = []
        if to_uid:
            cur_t = con_w.execute(
                "SELECT * FROM sessions WHERE user_id=? AND (transport='local' OR transport IS NULL) AND " + LIVE_SQL,
                (to_uid,),
            )
            for r in cur_t.fetchall():
                target_local.append(_row_dict(cur_t, r))
        space_map = _space_map(con_w)
    finally:
        con_w.close()

    # 建立所选源与目标同族副本的 logical 归属（仅正式执行 persist=True 时落库；预检纯内存只读）。
    if persist:
        con_l = _open_lineage(True)
        try:
            con_l.execute("BEGIN IMMEDIATE")
            all_related = list(selected_ids) + [r["id"] for r in target_local]
            for sid in all_related:
                row = rows_by_id.get(sid)
                if row:
                    _ensure_logical_for_sid(con_l, sid, title=row.get("title") or "")
            con_l.execute("COMMIT")
        except Exception:
            with contextlib.suppress(Exception):
                con_l.execute("ROLLBACK")
        finally:
            con_l.close()

    sids_all = [r["id"] for r in target_local] + selected_ids
    edge_map = _edge_mapping_info(sids_all)

    con_l = _open_lineage(True) if persist else _open_lineage_ro()
    try:
        inst_hash = {}
        inst_clone = {}
        for x in con_l.execute("SELECT sid, logical_id, content_hash, is_clone FROM instance").fetchall():
            inst_hash[x[0]] = (x[1], x[2])
            inst_clone[x[0]] = int(x[3] or 0)
        lid_of = {}
        for sid in set(sids_all):
            lid_of[sid] = _logical_for_sid(con_l, sid)
        # 为每个涉及 logical 计算家族遮蔽集（一次）。
        family_mask = {}
        involved_lids = {lid_of[s] for s in selected_ids if lid_of.get(s)}
        for lid_v in involved_lids:
            family_mask[lid_v] = _family_sids(con_l, lid_v, persist=persist)

        fp_cache = {}

        def _mask_for(sid, extra_mask_lid=None):
            lid_v = lid_of.get(sid)
            return set(family_mask.get(extra_mask_lid or lid_v) or family_mask.get(lid_v) or set()) | {sid}

        def _fp(sid, extra_mask_lid=None):
            if sid in fp_cache:
                return fp_cache[sid]
            fpath = _find_jsonl(sid)
            ch, sq, inf = _fingerprint_many_cached(
                con_l, [(sid, fpath, _mask_for(sid, extra_mask_lid))], write_cache=persist
            )[0]
            fp_cache[sid] = (ch, sq, inf, fpath)
            return fp_cache[sid]

        # 预批量预热本地候选指纹（单连接批量 IN 查询 + miss 批量算；persist=False 时只读不写回缓存）。
        warm_sids = _uniq(
            [s for s in selected_ids if ((rows_by_id.get(s) or {}).get("transport") or "local") == "local"]
            + [tr["id"] for tr in target_local if (tr.get("transport") or "local") == "local"]
        )
        warm_entries = [(_s, _find_jsonl(_s), _mask_for(_s)) for _s in warm_sids if _s not in fp_cache]
        if warm_entries:
            for _e, (_ch, _sq, _inf) in zip(
                warm_entries, _fingerprint_many_cached(con_l, warm_entries, write_cache=persist)
            ):
                fp_cache[_e[0]] = (_ch, _sq, _inf, _e[1])

        target_by_lid = collections.defaultdict(list)
        target_titles = collections.defaultdict(list)
        for tr in target_local:
            tl = lid_of.get(tr["id"])
            target_by_lid[tl].append(tr)
            tkey = tr.get("title") or ""
            target_titles[tkey].append(tr)

        items = []
        edge_blocked_any = False
        ask_blocked_any = False
        missing_any = False
        transcript_missing_any = False
        group_names_lookup = _group_names_for_sids(selected_ids)

        for src_sid in selected_ids:
            src = rows_by_id.get(src_sid)
            imode = item_modes.get(src_sid) or mode
            if imode not in ("copy", "move"):
                imode = mode
            it_extras = dict(extras)
            for k, v in (item_extras.get(src_sid) or {}).items():
                if k in it_extras:
                    it_extras[k] = bool(v)
            gnames = item_group_names.get(src_sid) or group_names_lookup.get(src_sid, [])
            if not src:
                missing_any = True
                items.append({
                    "src_sid": src_sid, "dst_sid": None, "title": "(会话不存在或已删除)",
                    "from_uid": from_uid, "from_label": _label_for_uid(from_uid, uid_map),
                    "to_uid": to_uid, "to_label": to_label, "transport": "local", "logical_id": None,
                    "group_names": gnames, "status": "not_found", "status_label": "会话不存在或已删除",
                    "planned_action": "blocked", "conflict_kind": "", "relation": "", "relation_label": "",
                    "decision": None, "allowed_decisions": [], "executable": False, "blocked": True,
                    "edge_mapped": False, "messages": 0, "hash_short": "", "space_name": "",
                    "reason": "源会话不存在或已被删除", "item_mode": imode, "extras": it_extras,
                    "overwrite_target_sid": None,
                })
                continue

            src_from_uid = src.get("user_id")
            lid = lid_of.get(src_sid)
            fpath = _find_jsonl(src_sid, src.get("cwd"))
            src_hash, src_seq, src_inf, _ = _fp(src_sid) if (src.get("transport") or "local") == "local" else (None, None, {"messages": 0}, None)
            msg_n = src_inf.get("messages") or 0
            sp_name = (space_map.get(src.get("space_id")) or {}).get("name") or ""
            chans = edge_map.get(src_sid, [])
            edge_mapped = bool(chans)
            allowed = []
            conflict_kind = ""
            relation = ""
            relation_label = ""
            reason = ""
            decision = None
            target_clone_sid = None
            status = "ready"
            status_label = "可直接处理"
            planned_action = imode
            executable = True
            blocked = False

            if (src.get("transport") or "local") == "cloud":
                status, status_label = "cloud_skipped", "云端会话跳过"
                planned_action, decision, executable = "skip", "skip", False
                reason = "云端会话仅在候选列表只读展示，不参与本地迁移"
            elif src_from_uid == to_uid or any(tr["id"] == src_sid for tr in target_local):
                status, status_label = "already_in_target", "已在目标账号"
                planned_action, decision, executable = "skip", "skip", False
                reason = "源会话当前已属于目标账号，无需重复写入"
            elif (src.get("transport") or "local") == "local" and not fpath:
                status, status_label = "transcript_missing", "本地转录文件缺失"
                planned_action, decision, executable, blocked = "blocked", None, False, True
                transcript_missing_any = True
                reason = "未找到该会话的本地 JSONL 转录文件，无法复制或迁移"
            else:
                t_fam = target_by_lid.get(lid) or []
                t_infos = []
                for tr in t_fam:
                    th, tsq, _ti, _tp = _fp(tr["id"])
                    t_infos.append((tr, th, tsq))
                ident = [tr for tr, th, _tsq in t_infos if src_hash and th and th == src_hash]
                if ident:
                    if imode == "copy":
                        if decisions.get(src_sid) in ("keep_both", "overwrite_clone"):
                            # 用户显式要求并存/覆盖克隆时继续冲突分支处理。
                            pass
                        else:
                            status, status_label = "skip_identical", "目标已有相同副本"
                            planned_action, decision, executable = "skip", "skip", False
                            reason = "目标账号已有规范化内容完全相同的副本，幂等跳过"
                    else:
                        if decisions.get(src_sid) == "skip":
                            status, status_label = "skip_identical", "目标已有相同副本（手动跳过）"
                            planned_action, decision, executable = "skip", "skip", False
                        else:
                            status, status_label = "same_content_move", "目标已有相同副本·移动后并存"
                            planned_action, decision, executable = "move", None, True
                            reason = "已按移动意图执行归属变更，目标侧相同内容会话并存"

                if not (status in ("skip_identical", "same_content_move") or
                        (status == "skip_identical")):
                    if t_infos and not (imode == "copy" and decisions.get(src_sid) == "skip" and ident):
                        # 目标有同族副本且未走默认相同跳过。
                        best_tr, best_h, best_seq = t_infos[0]
                        if len({h for _t, h, _s in t_infos if h}) == 1 and len({h for _t, h, _s in t_infos if h}) >= 1:
                            best_tr, best_h, best_seq = t_infos[0]
                        # 优先选与源最接近（前缀关系或独有最少）的目标副本做展示参考。
                        pstate, pahead, pcp, pla, prb, _ = _pair_state(src_seq, best_seq)
                        best_score = (0 if pstate in ("FastForward", "Ahead") else 1, la_dist := (pla + prb))
                        for cand in t_infos:
                            st_c, _ah, cp_c, la_c, rb_c, _ = _pair_state(src_seq, cand[2])
                            sc = (0 if st_c in ("FastForward", "Ahead") else 1, la_c + rb_c)
                            if sc < best_score:
                                best_score, (best_tr, best_h, best_seq) = sc, cand
                                pstate = st_c
                        state_src, state_label = STATE_LABELS.get(pstate, pstate), pstate
                        relation = pstate
                        if pstate in ("FastForward", "Ahead", "Diverge"):
                            conflict_kind = "linear" if pstate in ("FastForward", "Ahead") else "diverged"
                        else:
                            conflict_kind = "diverged"
                        if pstate == "FastForward":
                            relation_label = "目标副本内容更多（源可快进追上）"
                        elif pstate == "Ahead":
                            relation_label = "源副本内容更多（目标副本较少）"
                        elif pstate == "Diverge":
                            relation_label = "源与目标副本已双向分叉"
                        else:
                            relation_label = "目标存在同族副本"
                        clone_targets = [tr for tr in t_fam if inst_clone.get(tr["id"], 0) == 1]
                        allowed = [
                            {"value": "keep_both", "label": "并存保留（源与副本都保留）" if imode == "copy" else "并存移入（源改归属，目标并存两份）"},
                            {"value": "skip", "label": "跳过本条会话"},
                        ]
                        if imode == "copy" and clone_targets:
                            allowed.append({"value": "overwrite_clone", "label": "备份后覆盖目标克隆副本（仅限工具副本）"})
                        d_in = decisions.get(src_sid)
                        decision = d_in if d_in in ("keep_both", "skip", "overwrite_clone", "ask") else "keep_both"
                        status, status_label = "conflict", "目标有同族不同版本副本"
                        planned_action = imode
                        executable = True
                        if decision == "ask":
                            planned_action, executable, blocked = "blocked", False, True
                            ask_blocked_any = True
                            reason = "冲突策略要求询问确认，尚未选择处理方式"
                        elif decision == "skip":
                            planned_action, executable = "skip", False
                            reason = "已手动选择跳过本条"
                        elif decision == "overwrite_clone":
                            if clone_targets and imode == "copy":
                                target_clone_sid = clone_targets[0]["id"]
                                reason = "先备份目标工具克隆副本，再用源内容覆盖该克隆；不触碰非克隆会话"
                            else:
                                decision = "keep_both"
                                reason = "目标冲突副本不是本工具克隆副本（或当前为移动模式），已自动降级为并存保留，绝不覆盖原生会话"
                        else:
                            reason = "目标存在同族分叉/线性差异副本，默认并存保留不覆盖"
                    elif not ident and not t_fam:
                        if (src.get("title") or "") and (src.get("title") or "") in target_titles:
                            status, status_label = "same_title", "目标有同名但不同源会话"
                            planned_action = imode
                            reason = "目标有同名会话但来源不同（非同一血缘），不会覆盖或合并它"
                        else:
                            status = "ready"
                            status_label = "干净落地（目标无同族副本）"
                            planned_action = imode
                            decision = None
                            reason = "目标账号无同血缘会话"

            if planned_action == "move" and edge_mapped and not confirm_mapping:
                edge_blocked = True
                edge_blocked_any = True
            else:
                edge_blocked = False
            if edge_blocked:
                blocked, executable = True, False
                planned_action = "blocked"
                status_label = status_label + "（云端映射未确认）"
                reason = "E3 守卫：该会话存在 edge_sync_mapping 云端映射，移动前需确认清理映射（可改用复制模式，或显式加 --reset-cloud-mapping 后重试）"
            elif edge_mapped and imode == "move" and confirm_mapping:
                reason = (reason + "；" if reason else "") + "已确认移动时清理旧 msg_channel 映射（回滚可恢复）"

            # 显式 item_actions 覆盖（分组规划器使用；云端与已在目标项不可被强扭为写入）。
            act_ov = item_actions.get(src_sid)
            if act_ov in ("skip", "blocked", "copy", "move"):
                if status in ("cloud_skipped", "already_in_target") and act_ov != "skip":
                    pass
                elif act_ov == "skip":
                    planned_action, executable, blocked = "skip", False, False
                elif act_ov == "blocked":
                    planned_action, executable, blocked = "blocked", False, True
                else:
                    imode = act_ov
                    if edge_blocked and act_ov == "move":
                        planned_action, executable, blocked = "blocked", False, True
                    elif decision != "ask" and not blocked:
                        planned_action, executable = act_ov, True

            items.append({
                "src_sid": src_sid, "dst_sid": None, "title": _display_title(src),
                "from_uid": src_from_uid, "from_label": _label_for_uid(src_from_uid, uid_map),
                "to_uid": to_uid, "to_label": to_label, "transport": src.get("transport") or "local",
                "logical_id": lid, "group_names": gnames,
                "status": status, "status_label": status_label,
                "planned_action": planned_action, "conflict_kind": conflict_kind,
                "relation": relation, "relation_label": relation_label, "state": relation or None,
                "decision": decision, "allowed_decisions": allowed,
                "executable": bool(executable), "blocked": bool(blocked),
                "edge_blocked": edge_blocked, "edge_mapped": edge_mapped,
                "edge_channels": chans, "messages": msg_n, "hash_short": (src_hash or "")[:10],
                "space_name": sp_name, "reason": reason, "item_mode": imode, "extras": it_extras,
                "overwrite_target_sid": target_clone_sid,
            })

        summary = {
            "selected": len(selected_ids),
            "execute": sum(1 for it in items if it["executable"] and not it["blocked"] and it["planned_action"] in ("copy", "move")),
            "skip": sum(1 for it in items if it["planned_action"] == "skip" and it["status"] != "cloud_skipped"),
            "conflict": sum(1 for it in items if it["status"] == "conflict"),
            "cloud_skipped": sum(1 for it in items if it["status"] == "cloud_skipped"),
            "blocked_items": sum(1 for it in items if it["blocked"]),
            "identical_skip": sum(1 for it in items if it["status"] == "skip_identical" and it["planned_action"] == "skip"),
            "keep_both": sum(1 for it in items if it["decision"] == "keep_both" and it["executable"]),
        }

        block_reasons = []
        gates = []
        warnings = []
        if summary["selected"] == 0:
            block_reasons.append("未选择任何会话（空选不迁移，绝不默认迁移全部）")
        if not to_uid:
            block_reasons.append("目标账号为空或无法解析目标账号 uid")
        if from_uid and to_uid and from_uid == to_uid and items and not any(it["from_uid"] != to_uid for it in items) and not spec.get("group_ids"):
            block_reasons.append("来源账号与目标账号相同，且没有跨源分组会话需要处理")
        if edge_blocked_any:
            block_reasons.append("E3 守卫：存在带云端映射（edge_sync_mapping）的移动会话未勾选确认；请改用复制或确认移动并清理映射")
        if ask_blocked_any:
            block_reasons.append("存在尚未决定的冲突处理方式（ask），请逐项选择并存或跳过")
        if missing_any:
            block_reasons.append("所选会话中包含不存在或已删除的会话，请刷新列表后重新选择")
        if transcript_missing_any:
            block_reasons.append("所选会话中包含本地 JSONL 转录文件缺失的会话，无法复制或迁移")

        if compute_gates and persist:
            ok_lock, err_lock = _test_db_lock()
            gates.append({"key": "db_lock", "ok": bool(ok_lock), "warn": False,
                          "label": "数据库写锁可用" if ok_lock else "数据库当前被占用，无法取得写锁"})
            if not ok_lock:
                block_reasons.append("数据库写锁检查失败：%s" % (err_lock or "被其他进程占用"))
        elif compute_gates and not persist:
            gates.append({"key": "db_lock", "ok": True, "warn": False, "checked": False,
                          "label": "数据库写锁将在正式执行时于事务内检查（预检/预览不实测抢写锁）"})
        else:
            gates.append({"key": "db_lock", "ok": True, "warn": False, "label": "在跨进程迁移锁内事务执行"})

        snap_state = "unchecked"
        if to_uid and _HOOKS.get("cached_account_state"):
            try:
                snap_state = _HOOKS["cached_account_state"](to_uid) or "unchecked"
            except Exception:
                snap_state = "unchecked"
        snap_warn = snap_state == "unauthorized"
        gates.append({
            "key": "snapshot", "ok": not snap_warn, "warn": snap_warn,
            "label": "目标账号登录态未授权（不影响本地迁移）" if snap_warn else "目标账号登录态缓存状态：%s" % snap_state,
        })
        if snap_warn:
            warnings.append("目标账号登录态当前未授权：不影响本次本地归属/复制写库，但切到该账号前需先重新登录")
        if spec.get("trigger") in ("switch", "relay"):
            gates.append({"key": "switch_auth", "ok": True, "warn": snap_warn,
                          "label": "正式切号/接力将在在线令牌刷新预检中硬阻断未授权状态"})
        gates.append({"key": "selection", "ok": summary["selected"] > 0 and not missing_any,
                      "warn": False, "label": "已选择 %d 个会话，可执行写入 %d 个" % (summary["selected"], summary["execute"])})

        if summary["execute"] == 0 and not summary["blocked_items"]:
            # 「没有新内容/全部已存在」属于正常无操作而非预检阻断，避免 strict=True 调用方收到异常报错。
            if summary["identical_skip"] or summary["skip"]:
                n_sk = summary["skip"]
                warnings.append("没有需要写入的新内容（%d 个相同副本已跳过，其余项无需写入）" % n_sk)
            else:
                warnings.append("所选会话均无需写入（云端跳过或已在目标账号）")

        blocked = bool(block_reasons)
        draft_token = hashlib.sha256(
            ("%s|%s|%s|%s" % (from_uid or "", to_uid or "", mode, ",".join(sorted(selected_ids)))).encode("utf-8")
        ).hexdigest()[:16]
        return {
            "ok": True, "draft_token": draft_token, "mode": mode, "from_uid": from_uid,
            "from_label": _label_for_uid(from_uid, uid_map), "to_uid": to_uid, "to_label": to_label, "to_name": to_name,
            "client_running": bool(_HOOKS["client_running"]()) if _HOOKS.get("client_running") else False,
            "gates": gates, "blocked": blocked, "block_reasons": block_reasons,
            "summary": summary, "items": items, "carry": extras, "warnings": warnings,
        }
    finally:
        con_l.close()


def _group_names_for_sids(sids):
    if not sids:
        return {}
    sset = set(sids)
    con_l = _open_lineage(True)
    try:
        out = collections.defaultdict(list)
        for name, msj in con_l.execute("SELECT name, member_sids_json FROM tool_group WHERE enabled=1").fetchall():
            for sid in _loads(msj, []):
                if sid in sset and name not in out[sid]:
                    out[sid].append(name)
        return dict(out)
    finally:
        con_l.close()


def precheck(spec, persist=False):
    """预检/预览入口：默认只读（不落 family_alias、不抢 workbuddy.db 写锁）；正式执行请走 execute_transfer。"""
    plan = _build_plan(spec or {}, compute_gates=True, persist=bool(persist))
    clean_items = []
    for it in plan["items"]:
        d = dict(it)
        d.pop("extras", None)
        clean_items.append(d)
    out = {k: v for k, v in plan.items() if k != "items"}
    out["items"] = clean_items
    return out


# ---------------------------------------------------------------------------
# execute_transfer
# ---------------------------------------------------------------------------

def _backup_db_to(dst_path):
    ensure_dir(os.path.dirname(dst_path) or ".")
    if _HOOKS.get("backup_db"):
        _HOOKS["backup_db"](dst_path)
        return dst_path
    src = sqlite3.connect(_sqlite_ro_uri(db_file()), uri=True, timeout=15)
    dst = sqlite3.connect(dst_path)
    try:
        src.backup(dst)
    finally:
        src.close()
        dst.close()
    return dst_path


def _prepare_staging(src_sid, new_sid, logical_id, op_id, idx, dst_sid_override=None):
    src_path = _find_jsonl(src_sid)
    if not src_path or not os.path.isfile(_win_lp(src_path)):
        _raise("TRANSCRIPT_MISSING", "未找到会话 %s 的本地 JSONL 转录文件，已取消写入" % src_sid[:16])
    target_dir = os.path.dirname(src_path)
    ensure_dir(target_dir)
    dst_sid = dst_sid_override or new_sid
    dst_jsonl = os.path.join(target_dir, dst_sid + ".jsonl")
    stage_jsonl = os.path.join(target_dir, ".wbt-stage-%s-%d.tmp" % (op_id, idx))
    stage_dir = None
    try:
        _write_clone_jsonl(src_path, stage_jsonl, src_sid, dst_sid, logical_id)
        dst_dir = os.path.join(target_dir, dst_sid)
        src_att = os.path.join(target_dir, src_sid)
        if os.path.isdir(_win_lp(src_att)):
            stage_dir = os.path.join(target_dir, ".wbt-stagedir-%s" % dst_sid)
            if os.path.exists(_win_lp(stage_dir)):
                stage_dir = os.path.join(target_dir, ".wbt-stagedir-%s-%s" % (dst_sid, uuid.uuid4().hex[:6]))
            shutil.copytree(_win_lp(src_att), _win_lp(stage_dir))
        acp_data = None
        src_acp = os.path.join(target_dir, src_sid + ".acp-session.json")
        dst_acp = os.path.join(target_dir, dst_sid + ".acp-session.json")
        if os.path.isfile(_win_lp(src_acp)):
            acp_data = _read_json(src_acp, None)
            if isinstance(acp_data, dict):
                acp_data = dict(acp_data)
                acp_data["acpSessionId"] = dst_sid
            else:
                acp_data = None
        return {
            "src_jsonl": src_path, "stage_jsonl": stage_jsonl, "dst_jsonl": dst_jsonl,
            "stage_dir": stage_dir, "dst_dir": dst_dir, "dst_acp": dst_acp if acp_data is not None else None,
            "acp_data": acp_data, "target_dir": target_dir,
        }
    except Exception:
        # 暂存准备中途失败时自清理本次创建的暂存文件/目录（绝不触碰源文件），再原样抛出异常。
        with contextlib.suppress(Exception):
            _rmtree_lp(stage_dir)
        with contextlib.suppress(Exception):
            if os.path.exists(_win_lp(stage_jsonl)):
                os.remove(_win_lp(stage_jsonl))
        raise


def _place_staged_files(st, placed_files):
    if os.path.exists(_win_lp(st["dst_jsonl"])) and not os.path.exists(_win_lp(st["stage_jsonl"])):
        return
    os.replace(_win_lp(st["stage_jsonl"]), _win_lp(st["dst_jsonl"]))
    placed_files.append(st["dst_jsonl"])
    if st.get("stage_dir") and os.path.isdir(_win_lp(st["stage_dir"])):
        if not os.path.exists(_win_lp(st["dst_dir"])):
            _move_path(st["stage_dir"], st["dst_dir"])
            placed_files.append(st["dst_dir"])
        else:
            # dst_dir 已存在时合并复制暂存目录内容，避免附属目录文件丢失；不覆盖删除原有未冲突文件。
            shutil.copytree(_win_lp(st["stage_dir"]), _win_lp(st["dst_dir"]), dirs_exist_ok=True)
            _rmtree_lp(st["stage_dir"])
    if st.get("acp_data") is not None and st.get("dst_acp"):
        _write_json_atomic(st["dst_acp"], st["acp_data"])
        placed_files.append(st["dst_acp"])


def _cleanup_staging(st_list):
    for st in st_list or []:
        for key in ("stage_jsonl", "stage_dir"):
            p = st.get(key)
            if p and os.path.exists(_win_lp(p)):
                moved = _move_to_recycle(p, "quarantine-staging")
                if not moved and key == "stage_dir" and os.path.exists(_win_lp(p)):
                    # 隔离区移动失败时至少确保暂存副本不留在项目目录里。
                    with contextlib.suppress(Exception):
                        _discard_staging_files([{"stage_dir": p}])


def _discard_staging_files(st_list):
    """丢弃本批未提交的暂存文件（源文件完好，直接清理不占用隔离区空间）。"""
    for st in st_list or []:
        for key in ("stage_jsonl", "stage_dir"):
            p = st.get(key)
            try:
                if p and os.path.exists(_win_lp(p)):
                    if os.path.isdir(_win_lp(p)):
                        shutil.rmtree(_win_lp(p), ignore_errors=True)
                    else:
                        os.remove(_win_lp(p))
            except Exception:  # noqa: BLE001
                pass


def _purge_uncommitted_aliases(created_alias_sids):
    """清理预检准备阶段写入、但最终未落到 workbuddy.db 的孤儿 family_alias 别名。"""
    sids = _uniq([s for s in (created_alias_sids or []) if s])
    if not sids:
        return
    existing = set()
    try:
        con_w = _open_workbuddy_ro()
        try:
            for i in range(0, len(sids), 400):
                chunk = sids[i:i + 400]
                ph = ",".join("?" * len(chunk))
                for r in con_w.execute("SELECT id FROM sessions WHERE id IN (%s)" % ph, chunk).fetchall():
                    existing.add(r[0])
        finally:
            con_w.close()
    except Exception:
        # 无法确认目标库状态时宁可不删，绝不误删已落库会话的别名。
        return
    to_del = [s for s in sids if s not in existing]
    if not to_del:
        return
    con_l = _open_lineage(True)
    try:
        con_l.execute("BEGIN IMMEDIATE")
        for i in range(0, len(to_del), 400):
            chunk = to_del[i:i + 400]
            ph = ",".join("?" * len(chunk))
            con_l.execute("DELETE FROM family_alias WHERE sid IN (%s)" % ph, chunk)
        con_l.execute("COMMIT")
    except Exception:
        with contextlib.suppress(Exception):
            con_l.execute("ROLLBACK")
    finally:
        con_l.close()


def _abort_uncommitted_prep(st_list, created_alias_sids):
    _discard_staging_files(st_list)
    _purge_uncommitted_aliases(created_alias_sids)


def _cleanup_quarantine_staging(max_age_days=7):
    """清理隔离暂存区中超过保留期（默认 7 天）的历史失败暂存垃圾。"""
    qdir = os.path.join(data_dir(), "recycle", "quarantine-staging")
    if not os.path.isdir(_win_lp(qdir)):
        return 0
    cutoff = time.time() - max(1, int(max_age_days)) * 86400
    removed = 0
    try:
        names = os.listdir(_win_lp(qdir))
    except OSError:
        return 0
    for name in names:
        if not (name.endswith(".tmp") or name.startswith(".wbt-stagedir-")):
            continue
        p = os.path.join(qdir, name)
        try:
            if os.path.getmtime(_win_lp(p)) > cutoff:
                continue
            if os.path.isdir(_win_lp(p)):
                shutil.rmtree(_win_lp(p), ignore_errors=True)
            else:
                os.remove(_win_lp(p))
            removed += 1
        except OSError:
            pass
    return removed


def _insert_op_batch_rows(con_l, op_id, kind, mode, spec, plan, exec_entries, skipped_items, stamp, now_iso_v):
    from_uid = spec.get("from_uid") or plan.get("from_uid")
    con_l.execute("BEGIN IMMEDIATE")
    try:
        con_l.execute(
            "INSERT OR REPLACE INTO op_batch"
            "(id, op_id, kind, mode, status, from_uid, to_uid, from_label, to_label, to_name, idempotency_key,"
            " created_at, status_label, summary_json, db_backup, warnings_json, switch_op_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (op_id, op_id, kind, mode, "prepared", from_uid, plan.get("to_uid"),
             plan.get("from_label"), plan.get("to_label"), plan.get("to_name"), spec.get("idempotency_key"),
             now_iso_v, "正在准备迁移", _j({"execute": len(exec_entries)}), "", "[]", spec.get("switch_op_id")),
        )
        for idx, e in enumerate(exec_entries):
            iid = "%s-%03d" % (op_id, idx)
            con_l.execute(
                "INSERT OR REPLACE INTO op_item"
                "(item_id, id, op_id, src_sid, dst_sid, sid, action, status, from_uid, to_uid, title,"
                " pre_row_json, post_row_json, pre_hash, post_hash, switch_ids_json, files_json, extras_json) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (iid, op_id, op_id, e["src_sid"], e["dst_sid"], e["dst_sid"] or e["src_sid"], e["action"], "prepared",
                 e["from_uid"], e["to_uid"], e["title"], _j(e.get("pre_row_json") or {}),
                 _j(e.get("post_row_json") or {}), e.get("pre_hash"), e.get("post_hash"),
                 _j(e.get("switch_ids") or []), _j(e.get("files") or {}), _j(e.get("extras") or {})),
            )
        for s_it in skipped_items:
            iid = "%s-sk-%s" % (op_id, s_it["src_sid"][:12])
            con_l.execute(
                "INSERT OR REPLACE INTO op_item"
                "(item_id, id, op_id, src_sid, dst_sid, sid, action, status, from_uid, to_uid, title,"
                " pre_row_json, post_row_json, switch_ids_json, files_json, extras_json, error) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (iid, op_id, op_id, s_it["src_sid"], None, s_it["src_sid"], "skip", "skipped",
                 s_it.get("from_uid"), s_it.get("to_uid"), s_it.get("title"),
                 "{}", "{}", "[]", "{}", "{}", s_it.get("reason") or "跳过"),
            )
        con_l.execute("COMMIT")
    except Exception:
        with contextlib.suppress(Exception):
            con_l.execute("ROLLBACK")
        raise


def _result_from_manifest(m, mpath, replay=False):
    items_out = []
    for it in m.get("items") or []:
        if isinstance(it, dict):
            items_out.append(it)
    summary = {
        "execute": (m.get("moved") or 0) + (m.get("copied") or 0) if m.get("mode") != "fast_forward" else 1,
        "skip": len(m.get("skipped_items") or []),
    }
    summary_data = m.get("summary_data") if isinstance(m.get("summary_data"), dict) else {}
    out = {
        "ok": True,
        "result": "COPIED" if (m.get("copied") and not m.get("moved")) else ("MIGRATED" if m.get("mode") == "move" else "TRANSFER_DONE"),
        "op_id": m.get("op_id"), "report": m.get("report") or "已处理该批次",
        "moved": m.get("moved") or 0, "copied": m.get("copied") or 0,
        "skipped": len(m.get("skipped_items") or []) if isinstance(m.get("skipped_items"), list) else (m.get("skipped") or 0),
        "skipped_precheck": int(m.get("skipped_precheck") or 0),
        "skipped_items": m.get("skipped_items") or [],
        "summary": summary_data or summary, "items": items_out,
        "warnings": m.get("warnings") or [], "manifest": mpath, "manifest_path": mpath,
        "manifest_data": m, "db_backup": m.get("db_backup"),
        "from": m.get("from"), "to": m.get("to"),         "options": m.get("options") or {},
        "spaces_changed": bool(m.get("spaces_changed", False)),
        "client_restart_hint": m.get("client_restart_hint") or "",
    }
    if replay:
        out["idempotent_replay"] = True
    return out


def execute_transfer(spec):
    spec = dict(spec or {})
    op_id = _new_op_id()
    with _MigrationLock(timeout_ms=int(spec.get("lock_timeout_ms") or 15000)):
        idem_key = spec.get("idempotency_key")
        con_l = _open_lineage(True)
        try:
            if idem_key:
                r = con_l.execute(
                    "SELECT manifest_path, status, op_id FROM op_batch WHERE idempotency_key=? "
                    "ORDER BY created_at DESC LIMIT 1", (idem_key,)
                ).fetchone()
                if r:
                    mpath, bstatus, _boid = r[0], r[1], r[2]
                    m = _read_json(mpath, None) if mpath else None
                    if bstatus == "committed" and isinstance(m, dict):
                        return _result_from_manifest(m, mpath, replay=True)
                    # 幂等键全局至多执行一次：已回滚/失败/中断的键不允许再次触发新写入。
                    _raise("IDEMPOTENCY_CONSUMED",
                           "该 idempotency_key 已对应过批次 %s（状态：%s），为避免回滚后意外重建副本或重复执行，已拒绝本次写入。"
                           "如需重新执行请使用新的草稿/幂等键。" % (str(_boid or "")[:40], bstatus or "未知"))
        finally:
            con_l.close()

        # 顺带清理超过保留期的历史隔离暂存垃圾（失败不影响主流程）。
        with contextlib.suppress(Exception):
            _cleanup_quarantine_staging()

        # 锁内重跑 planner（不取非递归锁，DB 写锁由下方 BEGIN IMMEDIATE 保证；正式执行 persist=True）。
        plan = _build_plan(spec, compute_gates=False, persist=True)
        strict = spec.get("strict", True)
        if strict and plan.get("blocked"):
            _raise("PRECHECK_BLOCKED", "；".join(plan.get("block_reasons") or ["预检未通过"]) or "预检未通过")

        exec_items = [
            it for it in plan["items"]
            if it["planned_action"] in ("copy", "move") and it.get("executable") and not it.get("blocked")
        ]
        skipped_plan_items = [it for it in plan["items"] if it not in exec_items]
        # 预检不可执行（blocked / 非 executable 且非策略性 skip）与正常同 hash/同 lid 跳过区分统计。
        skipped_precheck_n = sum(
            1 for it in skipped_plan_items
            if it.get("blocked") or it.get("planned_action") == "blocked"
            or (not it.get("executable") and it.get("planned_action") != "skip")
        )
        skipped_items_out = [
            {
                "src_sid": x.get("src_sid"), "title": x.get("title"), "reason": x.get("reason"),
                "precheck": bool(
                    x.get("blocked") or x.get("planned_action") == "blocked"
                    or (not x.get("executable") and x.get("planned_action") != "skip")
                ),
            }
            for x in skipped_plan_items
        ]
        if not exec_items:
            return {
                "ok": True, "result": "TRANSFER_DONE", "op_id": None, "moved": 0, "copied": 0,
                "skipped": len(skipped_plan_items),
                "skipped_precheck": skipped_precheck_n, "skipped_items": skipped_items_out,
                "items": [], "warnings": ["没有需要写入的会话（已全部跳过）"],
                "report": "没有需要写入的新内容，0 写入", "summary": plan.get("summary"),
                "spaces_changed": False, "client_restart_hint": "",
            }

        kind = spec.get("kind") or ("group_follow" if spec.get("group_ids") else "transfer")
        stamp = _stamp()
        now_iso_v = now_iso()
        idem_seed = idem_key or op_id
        default_to_uid = plan.get("to_uid")
        if not default_to_uid:
            _raise("PRECHECK_BLOCKED", "目标账号 uid 为空")

        # 预登记 new_sid 进 family_alias，确保源与副本立刻共享同一遮蔽集。
        con_l = _open_lineage(True)
        try:
            con_l.execute("BEGIN IMMEDIATE")
            for it in exec_items:
                lid = _ensure_logical_for_sid(con_l, it["src_sid"], title=it.get("title") or "")
                it["logical_id"] = lid
            con_l.execute("COMMIT")
        except Exception:
            with contextlib.suppress(Exception):
                con_l.execute("ROLLBACK")
            con_l.close()
            raise
        con_l.close()

        exec_entries = []
        st_list = []
        created_alias_sids = []
        try:
            for idx, it in enumerate(exec_items):
                imode = it["planned_action"]
                item_to_uid = it.get("to_uid") or default_to_uid
                src_row = None
                con_w0 = _open_workbuddy_ro()
                try:
                    cur0 = con_w0.execute("SELECT * FROM sessions WHERE id=?", (it["src_sid"],))
                    src_row = _row_dict(cur0, cur0.fetchone())
                finally:
                    con_w0.close()
                if not src_row or not (src_row.get("deleted_at") in (None, -1, "-1", "")):
                    _raise("SESSION_CHANGED", "会话 %s 在预检后已被删除或不存在，已取消本批写入" % it["src_sid"][:16])
                actual_from_uid = src_row.get("user_id")
                if actual_from_uid != it.get("from_uid"):
                    _raise("SESSION_CHANGED", "会话 %s 当前归属已变化，请重新预检" % it["src_sid"][:16])

                lid = it["logical_id"]
                if imode == "copy" and it.get("decision") == "overwrite_clone" and it.get("overwrite_target_sid"):
                    action = "overwrite_clone"
                    dst_sid = it["overwrite_target_sid"]
                    new_sid = dst_sid
                    t_jsonl = _find_jsonl(dst_sid)
                    if not t_jsonl:
                        _raise("TRANSCRIPT_MISSING", "目标克隆副本转录文件缺失，无法覆盖")
                    backup_jsonl = os.path.join(backups_dir(), "overwrite-backup-%s-%s.jsonl" % (op_id, dst_sid))
                    ensure_dir(backups_dir())
                    shutil.copy2(t_jsonl, backup_jsonl)
                    st = _prepare_staging(it["src_sid"], new_sid, lid, op_id, idx, dst_sid_override=dst_sid)
                    st["dst_jsonl"] = st["stage_jsonl"]  # 下面替换目标文件时单独处理
                    st_list.append(st)
                    target_jsonl_real = t_jsonl
                elif imode == "copy":
                    action = "copy"
                    base_new_sid = str(uuid.uuid5(UUID_NAMESPACE, idem_seed + ":" + it["src_sid"]))
                    new_sid = base_new_sid
                    # 若候选 sid 已被旧的软删/其它归属会话占用（例如同幂等键回滚后再次复制），换新 uuid 避免 PK 冲突。
                    src_p_known = _find_jsonl(it["src_sid"]) or ""
                    src_dir_known = os.path.dirname(src_p_known) if src_p_known else ""
                    con_chk = _open_workbuddy_ro()
                    try:
                        while True:
                            exist = con_chk.execute("SELECT user_id, deleted_at FROM sessions WHERE id=?", (new_sid,)).fetchone()
                            if not exist:
                                break
                            cand_p = os.path.join(src_dir_known, new_sid + ".jsonl") if src_dir_known else ""
                            alive_here = exist[1] in (None, -1, "-1", "")
                            if alive_here and exist[0] == item_to_uid and cand_p and os.path.isfile(cand_p):
                                break  # 已存在的同目标存活副本走幂等恢复分支
                            new_sid = str(uuid.uuid4())
                    finally:
                        con_chk.close()
                    dst_sid = new_sid
                    # 若此前同 idempotency_key 的孤儿已写入且存活，直接复用不重复插入。
                    st = _prepare_staging(it["src_sid"], new_sid, lid, op_id, idx)
                    st_list.append(st)
                    backup_jsonl = None
                    target_jsonl_real = st["dst_jsonl"]
                else:
                    action = "move"
                    new_sid = it["src_sid"]
                    dst_sid = it["src_sid"]
                    st = None
                    backup_jsonl = None
                    target_jsonl_real = _find_jsonl(it["src_sid"])

                # 先把 src/new 两个 sid 都纳入家族别名，再算源 hash（防 Issue #49）。
                post_precomp_hash, post_precomp_stat, post_mask = None, None, None
                con_l = _open_lineage(True)
                try:
                    if action in ("copy", "overwrite_clone") and new_sid:
                        if not con_l.execute("SELECT 1 FROM family_alias WHERE sid=?", (new_sid,)).fetchone():
                            created_alias_sids.append(new_sid)
                    _register_alias(con_l, it["src_sid"], lid)
                    if action in ("copy", "overwrite_clone") and new_sid:
                        _register_alias(con_l, new_sid, lid)
                    con_l.commit()
                    src_path_known = _find_jsonl(it["src_sid"], src_row.get("cwd"))
                    ch, seq, info = _compute_for_sids(
                        it["src_sid"], extra_sids=(new_sid or dst_sid,), con_l=con_l, jsonl_path=src_path_known
                    )
                    # 在写事务外预先计算暂存副本指纹（暂存 JSONL 已完整落盘，路径与内容均已确定）。
                    post_mask = _family_sids(con_l, lid) | {it["src_sid"], dst_sid}
                    if action in ("copy", "overwrite_clone") and st and st.get("stage_jsonl"):
                        post_precomp_hash = _fingerprint_file(st["stage_jsonl"], post_mask, with_raw=False)[0]
                        pst = os.stat(_win_lp(st["stage_jsonl"]))
                        post_precomp_stat = (pst.st_size, pst.st_mtime_ns)
                finally:
                    con_l.close()
                pre_hash = ch
                src_file_stat = None
                if src_path_known and os.path.isfile(_win_lp(src_path_known)):
                    sst = os.stat(_win_lp(src_path_known))
                    src_file_stat = (sst.st_size, sst.st_mtime_ns)
                exp_hashes = spec.get("expected_hashes") or {}
                if it["src_sid"] in exp_hashes and exp_hashes[it["src_sid"]] != pre_hash:
                    _abort_uncommitted_prep(st_list, created_alias_sids)
                    _raise("SESSION_CHANGED", "会话 %s 内容指纹与预检预期不一致（迁移期间有新对话），已取消本批写入" % it["src_sid"][:16])

                pre_row = {
                    "user_id": src_row.get("user_id"), "space_id": src_row.get("space_id"),
                    "updated_at": src_row.get("updated_at"), "title": src_row.get("title"),
                    "custom_title": src_row.get("custom_title"), "unread": src_row.get("unread"),
                }
                extras_meta = dict(it.get("extras") or DEFAULT_EXTRAS)
                if action == "overwrite_clone":
                    con_tr = _open_workbuddy_ro()
                    try:
                        cur_tr = con_tr.execute(
                            "SELECT user_id, space_id, updated_at, title, custom_title, unread FROM sessions WHERE id=?",
                            (dst_sid,),
                        )
                        tpr = cur_tr.fetchone()
                    finally:
                        con_tr.close()
                    if tpr:
                        extras_meta["target_pre_row"] = {
                            "user_id": tpr[0], "space_id": tpr[1], "updated_at": tpr[2],
                            "title": tpr[3], "custom_title": tpr[4], "unread": tpr[5],
                        }
                entry = {
                    "src_sid": it["src_sid"], "dst_sid": dst_sid, "new_sid": new_sid,
                    "action": action, "mode": action if action != "overwrite_clone" else "copy",
                    "from_uid": actual_from_uid, "to_uid": item_to_uid, "title": it.get("title"),
                    "logical_id": lid, "pre_row_json": pre_row, "pre_hash": pre_hash,
                    "post_row_json": None, "post_hash": None, "switch_ids": [],
                    "files": {"backup_jsonl": backup_jsonl, "dst_jsonl": target_jsonl_real},
                    "extras": extras_meta, "st": st, "status": "committed",
                    "group_names": it.get("group_names") or [],
                    "_post_precomp_hash": post_precomp_hash, "_post_precomp_stat": post_precomp_stat,
                    "_post_mask": post_mask, "_src_file_stat": src_file_stat, "_src_path_known": src_path_known,
                }
                if it.get("decision") == "overwrite_clone":
                    entry["overwrite_downgraded"] = False
                exec_entries.append(entry)
        except Exception:
            _abort_uncommitted_prep(st_list, created_alias_sids)
            raise

        # 数据库备份放在 BEGIN IMMEDIATE 之前。
        backup_path = os.path.join(backups_dir(), "workbuddy-%s.db" % stamp)
        try:
            _backup_db_to(backup_path)
        except Exception as e:
            _abort_uncommitted_prep(st_list, created_alias_sids)
            _raise("BACKUP_FAILED", "数据库备份失败，已取消本批迁移（0 写入）：%s" % e)

        con_l = _open_lineage(True)
        try:
            _insert_op_batch_rows(con_l, op_id, kind, spec.get("mode") or plan.get("mode") or "copy",
                                  spec, plan, exec_entries, skipped_plan_items, stamp, now_iso_v)
        except Exception:
            _abort_uncommitted_prep(st_list, created_alias_sids)
            raise
        finally:
            con_l.close()

        placed_files = []
        db_committed = False
        warnings = list(plan.get("warnings") or [])
        comp_errors = []
        # 写事务前一次性建好 JSONL 路径快照映射；写事务内绝不触发 _jsonl_index / _find_jsonl / _open_lineage。
        jsonl_path_snap = {}
        for e in exec_entries:
            if e["action"] == "move":
                jsonl_path_snap[e["src_sid"]] = e["files"].get("dst_jsonl")
            else:
                jsonl_path_snap[e["dst_sid"]] = (e.get("files") or {}).get("dst_jsonl") or (e.get("st") or {}).get("dst_jsonl")
        con_w = _open_workbuddy_rw(15)
        tables = set()
        try:
            tables = _tables(con_w)
            con_w.execute("BEGIN IMMEDIATE")
            t_ms = now_ms()

            # 复核源行归属与存活、计算空间 membership 并先做空间规划（move + extras.spaces）。
            moved_spaces_all, merged_spaces_all, skipped_spaces_all = [], [], []
            auto_ids_all, auto_items_all = [], []
            src_uids_for_space = collections.defaultdict(list)
            for e in exec_entries:
                r = con_w.execute("SELECT user_id, deleted_at, space_id FROM sessions WHERE id=?",
                                  (e["src_sid"],)).fetchone()
                if not r or (r[1] is not None and str(r[1]) not in ("-1", "")):
                    _raise("SESSION_CHANGED", "事务内复核：源会话 %s 已删除，已回滚" % e["src_sid"][:16])
                if r[0] != e["from_uid"]:
                    _raise("SESSION_CHANGED", "事务内复核：源会话 %s 归属已变化，已回滚" % e["src_sid"][:16])
                if e["mode"] == "move" or e["action"] == "move":
                    src_uids_for_space[e["from_uid"]].append(e)

            for src_u, s_items in src_uids_for_space.items():
                if not any((it["extras"] or {}).get("spaces") for it in s_items):
                    continue
                sel_sids = [x["src_sid"] for x in s_items]
                membership = {}
                for x in s_items:
                    spid = x["pre_row_json"].get("space_id")
                    if spid and spid not in membership:
                        membership[spid] = [rr[0] for rr in con_w.execute(
                            "SELECT id FROM sessions WHERE space_id=? AND user_id=? AND (transport='local' OR transport IS NULL) AND "
                            + LIVE_SQL, (spid, src_u)
                        ).fetchall()]
                mover_fn = _HOOKS.get("space_plan_apply") or _space_plan_apply_local
                mv, mg, sk = mover_fn(con_w, src_u, default_to_uid, sel_sids, membership, t_ms)
                moved_spaces_all.extend(mv or [])
                merged_spaces_all.extend(mg or [])
                skipped_spaces_all.extend(sk or [])
                # 空间归属可能已由 space_plan_apply 合并改变，刷新这些源项 pre/post 的映射依据。
                for x in s_items:
                    cur_sp = con_w.execute("SELECT space_id FROM sessions WHERE id=?", (x["src_sid"],)).fetchone()
                    if cur_sp:
                        x["space_after_space_plan"] = cur_sp[0]

            # 自动化：仅按显式 automation_ids 处理（绝不默认全量搬移避免重复调度）。
            if "automations" in tables and "owner_user_id" in _cols(con_w, "automations"):
                explicit_auto = spec.get("automation_ids") or []
                if explicit_auto and any((it["extras"] or {}).get("automations") for it in exec_items):
                    for auto_chunk in _batched(explicit_auto, 500):
                        pha = ",".join("?" * len(auto_chunk))
                        for arow in con_w.execute("SELECT id, owner_user_id FROM automations WHERE id IN (%s)" % pha,
                                                  auto_chunk).fetchall():
                            if arow[1] and arow[1] != default_to_uid:
                                auto_ids_all.append(arow[0])
                                auto_items_all.append({"id": arow[0], "owner_user_id": arow[1]})
                                con_w.execute("UPDATE automations SET owner_user_id=? WHERE id=? AND owner_user_id=?",
                                              (default_to_uid, arow[0], arow[1]))

            for e in exec_entries:
                action = e["action"]
                extras_i = e["extras"] or {}
                if action == "move":
                    base_sp = e.get("space_after_space_plan", e["pre_row_json"].get("space_id"))
                    src_sp_mv = _space_row_for(con_w, base_sp)
                    mapped_sp = _map_space_id(con_w, e["to_uid"], base_sp, src_space_row=src_sp_mv)
                    mapped_sp = _ensure_valid_space_for_target(con_w, e["to_uid"], mapped_sp, src_space_row=src_sp_mv)
                    cur = con_w.execute(
                        "UPDATE sessions SET user_id=?, space_id=?, unread=0, title=?, custom_title=? WHERE id=? AND user_id=?",
                        (e["to_uid"], mapped_sp, e["pre_row_json"].get("title"),
                         e["pre_row_json"].get("custom_title"), e["src_sid"], e["from_uid"]),
                    )
                    if cur.rowcount != 1:
                        _raise("SESSION_CHANGED", "移动会话行更新行数异常，已整体回滚")
                    switch_ids = []
                    if "session_model_switch_events" in tables:
                        ev_rows = con_w.execute(
                            "SELECT id FROM session_model_switch_events WHERE session_id=? AND user_id=?",
                            (e["src_sid"], e["from_uid"]),
                        ).fetchall()
                        switch_ids = [x[0] for x in ev_rows]
                        if switch_ids:
                            for sw_chunk in _batched(switch_ids, 400):
                                con_w.execute(
                                    "UPDATE session_model_switch_events SET user_id=? WHERE id IN (%s)" % ",".join("?" * len(sw_chunk)),
                                    [e["to_uid"]] + sw_chunk,
                                )
                    e["switch_ids"] = switch_ids
                    e["post_row_json"] = dict(e["pre_row_json"], user_id=e["to_uid"], space_id=mapped_sp, unread=0)
                    # move 不改动 JSONL 内容，post_hash 即 pre_hash；事务内只做零读取的 os.stat 核对窗口内未变。
                    sp_stat = jsonl_path_snap.get(e["src_sid"])
                    cur_stat = None
                    if sp_stat and os.path.isfile(_win_lp(sp_stat)):
                        stt = os.stat(_win_lp(sp_stat))
                        cur_stat = (stt.st_size, stt.st_mtime_ns)
                    if e.get("_src_file_stat") is not None and cur_stat != e["_src_file_stat"]:
                        _raise("SESSION_CHANGED", "源转录文件在写入窗口内发生变化，已安全取消本批迁移（0 部分写入）")
                    e["post_hash"] = e["pre_hash"]
                elif action == "copy":
                    src_sp = _space_row_for(con_w, e["pre_row_json"].get("space_id"))
                    mapped_sp = _map_space_id(con_w, e["to_uid"], e["pre_row_json"].get("space_id"), src_space_row=src_sp)
                    copied_sp_rec = None
                    if not mapped_sp and src_sp and extras_i.get("spaces"):
                        new_sp, rec = _create_space_for_copy(con_w, e["to_uid"], src_sp, t_ms)
                        mapped_sp = new_sp
                        copied_sp_rec = rec
                    mapped_sp = _ensure_valid_space_for_target(con_w, e["to_uid"], mapped_sp, src_space_row=src_sp)
                    e["copied_space_rec"] = copied_sp_rec

                    # 检查幂等恢复：同 new_sid 行已存在且存活则不重复 INSERT、不覆盖文件。
                    ex_row = con_w.execute("SELECT user_id, deleted_at FROM sessions WHERE id=?", (e["dst_sid"],)).fetchone()
                    st = e["st"]
                    if ex_row and (ex_row[1] is None or str(ex_row[1]) in ("-1", "")):
                        if ex_row[0] == e["to_uid"] and st.get("dst_jsonl") and os.path.isfile(st["dst_jsonl"]):
                            # 已存在相同目标副本：清理本轮回产生的 stage 半成品到回收隔离区。
                            _cleanup_staging([st])
                            e["recovered_existing"] = True
                        else:
                            _raise("SESSION_CHANGED", "目标副本 ID 冲突，已整体回滚")
                    else:
                        _place_staged_files(st, placed_files)
                        # 再检查（刚 replace 的目标路径存在）。
                        cur_s = con_w.execute("SELECT * FROM sessions WHERE id=?", (e["src_sid"],))
                        src_dict = _row_dict(cur_s, cur_s.fetchone())
                        new_dict = dict(src_dict)
                        # 保留源 created_at / last_activity_at，避免批量补齐旧会话在客户端「最近」里刷屏成刚刚。
                        # updated_at 维持 t_ms：供 lineage instance.updated_at 及外部同步判重使用；用量截断由 JSONL 内
                        # toolbox-origin 标记位置决定，与 last_activity_at 无关，且副本不写 session_usage。
                        src_c_at = src_dict.get("created_at")
                        src_la_at = src_dict.get("last_activity_at")
                        if src_la_at is None:
                            src_la_at = src_dict.get("updated_at")
                        if src_la_at is None:
                            src_la_at = src_c_at
                        new_dict.update({
                            "id": e["dst_sid"], "user_id": e["to_uid"],
                            "created_at": src_c_at if src_c_at is not None else t_ms,
                            "updated_at": t_ms,
                            "last_activity_at": src_la_at if src_la_at is not None else t_ms,
                            "unread": 0, "space_id": mapped_sp,
                        })
                        # 原生 group_id/group_title 属于源账号的云端定时任务分组，跨账号复制不继承（防挂到目标账号同名/占用任务上）。
                        if "group_id" in new_dict:
                            new_dict["group_id"] = None
                        if "group_title" in new_dict:
                            new_dict["group_title"] = None
                        if str(src_dict.get("status") or "").lower() in _BUSY_STATUS_LOWER:
                            new_dict["status"] = "completed"
                        if "deleted_at" in new_dict:
                            new_dict["deleted_at"] = src_dict.get("deleted_at")
                        cols = list(new_dict.keys())
                        con_w.execute(
                            "INSERT INTO sessions(%s) VALUES (%s)" % (",".join(cols), ",".join("?" * len(cols))),
                            [new_dict[c] for c in cols],
                        )
                    # 绝不写 session_usage / session_turn_interruptions / edge_sync_mapping。
                    pr = con_w.execute("SELECT user_id, space_id, updated_at, title, custom_title, unread FROM sessions WHERE id=?",
                                       (e["dst_sid"],)).fetchone()
                    e["post_row_json"] = {
                        "user_id": pr[0], "space_id": pr[1], "updated_at": pr[2],
                        "title": pr[3], "custom_title": pr[4], "unread": pr[5],
                    }
                    dst_real_p = jsonl_path_snap.get(e["dst_sid"]) or e["st"]["dst_jsonl"]
                    stt = os.stat(_win_lp(dst_real_p)) if os.path.isfile(_win_lp(dst_real_p)) else None
                    cur_stat = (stt.st_size, stt.st_mtime_ns) if stt else None
                    if e.get("_post_precomp_hash") and cur_stat is not None and cur_stat == e.get("_post_precomp_stat"):
                        e["post_hash"] = e["_post_precomp_hash"]
                    elif e.get("recovered_existing") and dst_real_p:
                        e["post_hash"] = _fingerprint_file(dst_real_p, e.get("_post_mask"), with_raw=False)[0] or e["pre_hash"]
                    else:
                        _raise("SESSION_CHANGED", "副本暂存文件在落位窗口内发生变化，已安全取消本批迁移")
                elif action == "overwrite_clone":
                    # 覆盖工具克隆副本：先 os.replace 文件，再更新目标行并核对 rowcount。备份已在事务前做好。
                    real_target = e["files"]["dst_jsonl"]
                    os.replace(e["st"]["stage_jsonl"], real_target)
                    e["files"]["dst_jsonl"] = real_target
                    cur_u = con_w.execute(
                        "UPDATE sessions SET title=?, custom_title=?, updated_at=?, status=CASE WHEN LOWER(COALESCE(status,'')) IN ('working','running','pending','in_progress','error') THEN 'completed' ELSE status END WHERE id=? AND user_id=?",
                        (e["pre_row_json"].get("title"), e["pre_row_json"].get("custom_title"), t_ms, e["dst_sid"], e["to_uid"]),
                    )
                    if cur_u.rowcount != 1:
                        _raise("SESSION_CHANGED", "覆盖克隆的目标行更新行数异常，已整体回滚")
                    stt = os.stat(_win_lp(real_target)) if os.path.isfile(_win_lp(real_target)) else None
                    cur_stat = (stt.st_size, stt.st_mtime_ns) if stt else None
                    if e.get("_post_precomp_hash") and cur_stat is not None and cur_stat == e.get("_post_precomp_stat"):
                        e["post_hash"] = e["_post_precomp_hash"]
                    else:
                        e["post_hash"] = _fingerprint_file(real_target, e.get("_post_mask"), with_raw=False)[0] or e["pre_hash"]
                    e["post_row_json"] = dict(e["pre_row_json"], updated_at=t_ms)

            con_w.execute("COMMIT")
            db_committed = True

            # workbuddy.db 提交后再更新 lineage.db 为 committing（不在主库写锁内开新的 SQLite 连接）。
            con_lc = _open_lineage(True)
            try:
                con_lc.execute("BEGIN IMMEDIATE")
                con_lc.execute("UPDATE op_batch SET status='committing', db_backup=? WHERE op_id=?", (backup_path, op_id))
                for i_e, e in enumerate(exec_entries):
                    con_lc.execute(
                        "UPDATE op_item SET post_hash=?, post_row_json=?, switch_ids_json=?, files_json=? WHERE item_id=?",
                        (e["post_hash"], _j(e.get("post_row_json") or {}), _j(e.get("switch_ids") or []),
                         _j(e.get("files") or {}), "%s-%03d" % (op_id, i_e)),
                    )
                con_lc.execute("COMMIT")
            except Exception as lc_ex:
                with contextlib.suppress(Exception):
                    con_lc.execute("ROLLBACK")
                warnings.append("批次账本中间状态更新失败（主数据已提交，不影响回滚）：%s" % lc_ex)
            finally:
                con_lc.close()
        except Exception as ex:
            if not db_committed:
                with contextlib.suppress(Exception):
                    con_w.execute("ROLLBACK")
                # 文件补偿：新建落盘文件移到 recycle（绝不硬删）；overwrite 覆盖恢复备份文件。
                for fp in placed_files:
                    if os.path.exists(fp):
                        if not _move_to_recycle(fp, os.path.join(op_id, "failed-rollback")):
                            comp_errors.append({"path": fp, "action": "recycle_new_file", "error": "移入回收区失败（文件仍保留在原处）"})
                _abort_uncommitted_prep(st_list, created_alias_sids)
                for e in exec_entries:
                    if e["action"] == "overwrite_clone" and e["files"].get("backup_jsonl") and os.path.isfile(e["files"]["backup_jsonl"]):
                        tmpb = e["files"]["dst_jsonl"] + ".wbt-restore-" + uuid.uuid4().hex[:6]
                        try:
                            shutil.copy2(e["files"]["backup_jsonl"], tmpb)
                            os.replace(tmpb, e["files"]["dst_jsonl"])
                        except Exception as comp_ex:
                            comp_errors.append({"path": e["files"]["dst_jsonl"], "action": "restore_overwrite_backup",
                                                "error": str(comp_ex)})
                        finally:
                            with contextlib.suppress(OSError):
                                if os.path.exists(tmpb):
                                    os.remove(tmpb)
            if comp_errors:
                for ce in comp_errors:
                    warnings.append("补偿恢复未完成：%s（%s）：%s" % (ce.get("action"), ce.get("path"), ce.get("error")))
            con_lf = _open_lineage(True)
            try:
                summ = {"error": str(ex), "recoverable": not db_committed, "compensation_errors": comp_errors}
                con_lf.execute("UPDATE op_batch SET status='failed', status_label=?, summary_json=?, warnings_json=? WHERE op_id=?",
                               ("写入失败（已回滚）" if not db_committed else "数据库已提交（后续补偿中）",
                                _j(summ), _j(warnings), op_id))
                con_lf.commit()
            except Exception:
                with contextlib.suppress(Exception):
                    con_lf.rollback()
            finally:
                con_lf.close()
            if _is_tool_error(ex):
                try:
                    ex.compensation_errors = comp_errors
                except Exception:
                    pass
                raise
            comp_note = ("；补偿恢复警告：%d 项未自动完成，详见批次 warnings/备份" % len(comp_errors)) if comp_errors else ""
            cls_err = _tool_error_class() or _FallbackToolError
            err_obj = cls_err("DB_ERROR", "写入数据库失败，已回滚事务并回收临时文件：%s%s" % (ex, comp_note))
            try:
                err_obj.compensation_errors = comp_errors
            except Exception:
                pass
            raise err_obj
        finally:
            con_w.close()
        # 清理未落位的暂存残留（如 overwrite_clone 的 staging 附属目录），移入 recycle/quarantine 不遗留隐藏垃圾。
        _cleanup_staging(st_list)

        # COMMIT 成功后执行非关键随附钩子（失败只记 warnings）。
        committed_entries = [e for e in exec_entries if e.get("status") == "committed"]
        memory_rec, conn_rec = None, None
        memory_records, connector_records = [], []
        cloud_mapping = None
        cloud_mapping_records = []
        by_src = collections.defaultdict(list)
        plan_item_by_src = {x["src_sid"]: x for x in plan["items"]}
        for e in committed_entries:
            by_src[e["from_uid"]].append(e)
        for src_u, ents in by_src.items():
            if any((e["extras"] or {}).get("memory") for e in ents) and _HOOKS.get("merge_memory"):
                try:
                    mr = _HOOKS["merge_memory"](src_u, default_to_uid, stamp)
                    if mr:
                        mr2 = dict(mr)
                        mr2["src_uid"] = src_u
                        memory_records.append(mr2)
                        if memory_rec is None:
                            memory_rec = mr
                except Exception as e:
                    warnings.append("记忆随附失败（主数据已提交）：%s" % e)
            if any((e["extras"] or {}).get("connectors") for e in ents) and _HOOKS.get("merge_connectors"):
                try:
                    cr = _HOOKS["merge_connectors"](src_u, default_to_uid, stamp)
                    if cr:
                        cr2 = dict(cr)
                        cr2["src_uid"] = src_u
                        connector_records.append(cr2)
                        if conn_rec is None:
                            conn_rec = cr
                except Exception as e:
                    warnings.append("连接器随附失败（主数据已提交）：%s" % e)
            # 仅删除明确勾选 extras.cloud_mapping 的移动会话映射；confirm_mapping_move 只放行 E3 门禁，不作为删映射依据。
            cm_sids = [
                e["src_sid"] for e in ents
                if e["action"] == "move" and (e["extras"] or {}).get("cloud_mapping")
            ]
            cm_sids = _uniq(cm_sids)
            if cm_sids and _HOOKS.get("reset_cloud_mapping"):
                try:
                    cmr = _HOOKS["reset_cloud_mapping"](cm_sids, src_u, stamp)
                    if cmr:
                        cloud_mapping_records.append(cmr)
                        if cloud_mapping is None:
                            cloud_mapping = dict(cmr)
                        else:
                            cloud_mapping.setdefault("dbs", []).extend(cmr.get("dbs") or [])
                            cloud_mapping["deleted_mapping"] = (cloud_mapping.get("deleted_mapping") or 0) + (cmr.get("deleted_mapping") or 0)
                            cloud_mapping["deleted_image"] = (cloud_mapping.get("deleted_image") or 0) + (cmr.get("deleted_image") or 0)
                except Exception as e:
                    warnings.append("云端映射重置失败（会话归属已提交）：%s" % e)

        copied_spaces_all = [e["copied_space_rec"] for e in committed_entries if e.get("copied_space_rec")]
        spaces_changed = bool(
            copied_spaces_all or moved_spaces_all or merged_spaces_all
            or any(
                ((e.get("post_row_json") or {}).get("space_id") or None)
                != ((e.get("pre_row_json") or {}).get("space_id") or None)
                for e in committed_entries
            )
        )
        client_restart_hint = (
            "分组归属已写入；若客户端正在运行，侧边栏新分组需重启 WorkBuddy 客户端后完整显示"
            if spaces_changed else ""
        )
        copied_n = sum(1 for e in committed_entries if e["action"] in ("copy", "overwrite_clone"))
        moved_n = sum(1 for e in committed_entries if e["action"] == "move")
        written_n = copied_n + moved_n
        uid_map, _ = _accounts_info()
        to_name_final = plan.get("to_name") or _label_for_uid(default_to_uid, uid_map)
        mpath = os.path.join(backups_dir(), "migrate-%s-%s.json" % (stamp, op_id[-6:]))
        committed_at_iso = now_iso()
        committed_ts = time.time()

        manifest = {
            "version": 3, "op_id": op_id, "kind": kind,
            "mode": spec.get("mode") or ("copy" if all(e["action"] != "move" for e in committed_entries) else "move"),
            "idempotency_key": idem_key, "switch_op_id": spec.get("switch_op_id"),
            "created_at": now_iso_v, "committed_at": committed_at_iso,
            "committed_ts": committed_ts,
            "from": {"uid": plan.get("from_uid"), "name": plan.get("from_label")},
            "to": {"uid": default_to_uid, "name": to_name_final},
            "session_ids": [e["src_sid"] for e in committed_entries],
            "sessions": [{"id": e["src_sid"], "title": e["title"]} for e in committed_entries],
            "moved": moved_n, "copied": copied_n, "written": written_n,
            "skipped": len(skipped_plan_items),
            "skipped_precheck": skipped_precheck_n,
            "skipped_items": skipped_items_out,
            "switch_event_ids": _uniq([sid for e in committed_entries for sid in (e.get("switch_ids") or [])]),
            "moved_spaces": moved_spaces_all, "merged_spaces": merged_spaces_all,
            "skipped_spaces": skipped_spaces_all, "copied_spaces": copied_spaces_all,
            "automation_ids": auto_ids_all, "automation_items": auto_items_all,
            "memory": memory_rec, "memory_records": memory_records,
            "connectors": conn_rec, "connector_records": connector_records,
            "cloud_mapping": cloud_mapping, "cloud_mapping_records": cloud_mapping_records,
            "options": plan.get("carry") or DEFAULT_EXTRAS, "carry": plan.get("carry") or DEFAULT_EXTRAS,
            "items": [
                {
                    "src_sid": e["src_sid"], "dst_sid": e["dst_sid"], "from_uid": e["from_uid"], "to_uid": e["to_uid"],
                    "title": e["title"], "pre_row_json": e["pre_row_json"], "post_row_json": e["post_row_json"],
                    "pre_hash": e["pre_hash"], "post_hash": e["post_hash"], "action": e["action"],
                    "mode": e["mode"], "status": e["status"], "switch_event_ids": e.get("switch_ids") or [],
                    "logical_id": e["logical_id"], "files": e.get("files") or {}, "extras": e.get("extras") or {},
                }
                for e in committed_entries
            ],
            "files_created": [p for p in placed_files],
            "db_backup": backup_path, "warnings": warnings, "rolled_back_at": None,
            "spaces_changed": spaces_changed, "client_restart_hint": client_restart_hint,
            "report": ("复制 %d 个（源保留）、移动 %d 个到「%s」、跳过 %d 个；已备份数据库 %s%s" % (
                copied_n, moved_n, to_name_final, len(skipped_plan_items), os.path.basename(backup_path),
                ("；" + "；".join(warnings[:3])) if warnings else ""
            )),
        }

        # lineage.db 最终提交。
        con_l = _open_lineage(True)
        try:
            con_l.execute("BEGIN IMMEDIATE")
            con_l.execute(
                "UPDATE op_batch SET status='committed', committed_at=?, status_label='已提交', manifest_path=?, "
                "summary_json=?, warnings_json=? WHERE op_id=?",
                (committed_at_iso, mpath, _j({
                    "moved": moved_n, "copied": copied_n, "written": written_n,
                    "skipped": len(skipped_plan_items),
                    "moved_spaces": moved_spaces_all, "merged_spaces": merged_spaces_all,
                    "copied_spaces": copied_spaces_all,
                    "automation_ids": auto_ids_all, "automation_items": auto_items_all,
                }), _j(warnings), op_id),
            )
            for idx, e in enumerate(committed_entries):
                item_status = "committed"
                con_l.execute(
                    "UPDATE op_item SET status=?, post_hash=?, post_row_json=?, switch_ids_json=?, files_json=? WHERE item_id=?",
                    (item_status, e["post_hash"], _j(e["post_row_json"]), _j(e.get("switch_ids") or []),
                     _j(e.get("files") or {}), "%s-%03d" % (op_id, idx)),
                )
            for e in committed_entries:
                lid = e["logical_id"] or _ensure_logical_for_sid(con_l, e["src_sid"], title=e["title"] or "")
                con_l.execute("UPDATE logical_session SET updated_at=? WHERE logical_id=?", (now_iso(), lid))
                _register_alias(con_l, e["src_sid"], lid)
                if e["action"] in ("copy", "overwrite_clone") and e["dst_sid"] != e["src_sid"]:
                    _register_alias(con_l, e["dst_sid"], lid)
                elif e["action"] == "overwrite_clone":
                    _register_alias(con_l, e["dst_sid"], lid)
                if e["action"] == "copy":
                    con_w2 = _open_workbuddy_ro()
                    try:
                        cur2 = con_w2.execute("SELECT * FROM sessions WHERE id=?", (e["dst_sid"],))
                        new_r = _row_dict(cur2, cur2.fetchone())
                        cur3 = con_w2.execute("SELECT * FROM sessions WHERE id=?", (e["src_sid"],))
                        src_r_now = _row_dict(cur3, cur3.fetchone())
                    finally:
                        con_w2.close()
                    if new_r:
                        _upsert_instance_row(con_l, e["dst_sid"], lid, new_r, is_clone=1,
                                             cloned_from_sid=e["src_sid"], origin_kind="copy",
                                             exclude_usage=1, content_hash=e["post_hash"], recycled_at=None)
                    # 同步回写源副本的内容指纹：源与刚生成的克隆同 hash，
                    # 避免源 instance.content_hash 仍为 NULL 时被三口径误计成「未采集的独立版本」。
                    src_h = e.get("pre_hash") or e.get("post_hash")
                    if src_h:
                        if con_l.execute("SELECT 1 FROM instance WHERE sid=?", (e["src_sid"],)).fetchone():
                            con_l.execute("UPDATE instance SET content_hash=?, fp_mask_hash=NULL WHERE sid=?", (src_h, e["src_sid"]))
                        elif src_r_now:
                            _upsert_instance_row(con_l, e["src_sid"], lid, src_r_now, content_hash=src_h)
                elif e["action"] == "overwrite_clone":
                    con_l.execute("UPDATE instance SET content_hash=?, fp_mask_hash=NULL, last_uid=?, updated_at_iso=? WHERE sid=?",
                                  (e["post_hash"], e["to_uid"], now_iso(), e["dst_sid"]))
                else:
                    con_l.execute(
                        "UPDATE instance SET last_uid=?, space_id=?, content_hash=?, fp_mask_hash=NULL, updated_at_iso=? WHERE sid=?",
                        (e["to_uid"], (e["post_row_json"] or {}).get("space_id"), e["post_hash"], now_iso(), e["src_sid"]),
                    )
                    # 若 instance 尚未存在（如极端手工数据），兜底插入。
                    if not con_l.execute("SELECT 1 FROM instance WHERE sid=?", (e["src_sid"],)).fetchone():
                        con_w2 = _open_workbuddy_ro()
                        try:
                            cur2 = con_w2.execute("SELECT * FROM sessions WHERE id=?", (e["src_sid"],))
                            mr = _row_dict(cur2, cur2.fetchone())
                        finally:
                            con_w2.close()
                        if mr:
                            _upsert_instance_row(con_l, e["src_sid"], lid, mr, content_hash=e["post_hash"])
                act_label = "复制到" if e["action"] != "move" else "移动到"
                extra_desc = ""
                if e["action"] == "move":
                    extra_desc = "（源归属已变更，新会话仍用 ID %s）" % e["src_sid"][:8]
                else:
                    extra_desc = "（源保留，新会话 ID …%s）" % (e["dst_sid"] or "")[-4:]
                _insert_event(
                    con_l, event_key="op:%s:%s:%s" % (op_id, e["src_sid"], e["dst_sid"]), logical_id=lid,
                    type_="move" if e["action"] == "move" else "copy",
                    from_uid=e["from_uid"], from_label=_label_for_uid(e["from_uid"], uid_map),
                    to_uid=e["to_uid"], to_label=_label_for_uid(e["to_uid"], uid_map),
                    sid=e["src_sid"] if e["action"] == "move" else e["dst_sid"],
                    src_sid=e["src_sid"], dst_sid=e["dst_sid"], confidence="observed",
                    ref=os.path.basename(mpath), op_id=op_id,
                    description="%s %s%s" % (act_label, _label_for_uid(e["to_uid"], uid_map), extra_desc),
                )
            con_l.execute("COMMIT")
        except Exception as e:
            with contextlib.suppress(Exception):
                con_l.execute("ROLLBACK")
            warnings.append("血缘元数据收尾失败（会话数据已提交）：%s" % e)
        finally:
            con_l.close()

        manifest["warnings"] = warnings
        # 注意：此处 workbuddy.db 已 COMMIT 成功，清单文件或收尾 UPDATE 异常绝不能向调用方抛错（否则会造成「报错但已写入」的假失败）。
        try:
            _write_json_atomic(mpath, manifest)
        except Exception as e:
            warnings.append("迁移已提交成功，但迁移清单文件写入失败（不影响已写入对话及按批次回滚）：%s" % e)
            manifest["warnings"] = warnings
        try:
            con_l = _open_lineage(True)
            try:
                con_l.execute("UPDATE op_batch SET manifest_path=?, warnings_json=? WHERE op_id=?",
                              (mpath if os.path.isfile(mpath) else "", _j(warnings), op_id))
                con_l.commit()
            finally:
                con_l.close()
        except Exception as e:
            warnings.append("更新批次清单索引失败（不影响已提交数据与回滚）：%s" % e)
        # manifest_path 若未成功落盘则不在返回值中误导调用方去读不存在的文件。
        manifest_on_disk = os.path.isfile(mpath)
        resp_manifest_path = mpath if manifest_on_disk else ""

        result_str = "COPIED" if (copied_n and not moved_n) else ("MIGRATED" if moved_n and not copied_n else "TRANSFER_DONE")
        report = ("已复制 %d 个对话（源保留），已移动 %d 个对话（源归属已变），跳过 %d 个；备份：%s%s" % (
            copied_n, moved_n, len(skipped_plan_items), backup_path,
            ("；警告：" + "；".join(warnings)) if warnings else ""
        ))
        return {
            "ok": True, "result": result_str, "op_id": op_id, "report": report,
            "moved": moved_n, "copied": copied_n, "skipped": len(skipped_plan_items),
            "skipped_precheck": skipped_precheck_n, "skipped_items": skipped_items_out,
            "written": written_n, "summary": plan.get("summary"),
            "items": manifest["items"], "warnings": warnings,
            "manifest": resp_manifest_path, "manifest_path": resp_manifest_path, "manifest_data": manifest,
            "db_backup": backup_path, "from": manifest["from"], "to": manifest["to"],
            "options": manifest["options"],
            "spaces_changed": spaces_changed, "client_restart_hint": client_restart_hint,
        }


# ---------------------------------------------------------------------------
# 快进同步 fast_forward
# ---------------------------------------------------------------------------

def _tail_lines_after_norm(raw_lines, norm_count):
    """从原始行中取规范化序列跳过 norm_count 个有效条目之后的原始行（不含空行/origin 行）。"""
    seen = 0
    out = []
    for ln in raw_lines or []:
        if is_origin_line(ln) or not ln.strip():
            continue
        if seen >= norm_count:
            out.append(ln.rstrip("\r\n"))
        seen += 1
    return out


def fast_forward(from_sid, to_sid):
    if not from_sid or not to_sid or from_sid == to_sid:
        _raise("NOT_FAST_FORWARD", "快进需要两个不同的会话 ID")
    with _MigrationLock(timeout_ms=15000):
        con_w = _open_workbuddy_ro()
        try:
            rows = {}
            for s in (from_sid, to_sid):
                cur = con_w.execute("SELECT * FROM sessions WHERE id=?", (s,))
                rows[s] = _row_dict(cur, cur.fetchone())
        finally:
            con_w.close()
        if not rows[from_sid] or not rows[to_sid]:
            _raise("SESSION_NOT_FOUND", "快进源或目标会话不存在")

        con_l = _open_lineage(True)
        try:
            la = _logical_for_sid(con_l, from_sid)
            lb = _logical_for_sid(con_l, to_sid)
            if not la or la != lb:
                _raise("NOT_FAST_FORWARD", "两个会话不属于同一血缘家族，禁止快进覆盖")
            mask = _family_sids(con_l, la, persist=True) | {from_sid, to_sid}
        finally:
            con_l.close()

        from_p = _find_jsonl(from_sid, rows[from_sid].get("cwd"))
        to_p = _find_jsonl(to_sid, rows[to_sid].get("cwd"))
        pre_hash, seq_from, inf_from = _fingerprint_file(from_p, mask, with_raw=True)
        dst_pre_hash, seq_to, inf_to = _fingerprint_file(to_p, mask, with_raw=True)
        if seq_from is None or seq_to is None:
            _raise("NOT_FAST_FORWARD", "源或目标转录文件缺失，无法快进")
        if not (len(seq_from) > len(seq_to) and seq_from[:len(seq_to)] == seq_to):
            _raise("NOT_FAST_FORWARD", "领先方不是落后方的严格超集（存在分叉或方向错误），禁止快进")

        tail_raw = _tail_lines_after_norm(inf_from["raw_lines"], len(seq_to))
        extra_lines = [_boundary_replace(ln, from_sid, to_sid) for ln in tail_raw]
        op_id = "ff-" + _new_op_id()
        ensure_dir(backups_dir())
        backup_jsonl = os.path.join(backups_dir(), "fp-backup-%s.jsonl" % op_id)
        shutil.copy2(to_p, backup_jsonl)

        now_i, t_ms = now_iso(), now_ms()
        uid_map, _ = _accounts_info()
        stamp = _stamp()
        mpath = os.path.join(backups_dir(), "migrate-%s-ff.json" % stamp)
        item = {
            "src_sid": from_sid, "dst_sid": to_sid, "from_uid": rows[from_sid].get("user_id"),
            "to_uid": rows[to_sid].get("user_id"), "title": _display_title(rows[to_sid]),
            "pre_row_json": {"user_id": rows[to_sid].get("user_id"), "updated_at": rows[to_sid].get("updated_at")},
            "post_row_json": {"user_id": rows[to_sid].get("user_id"), "updated_at": rows[to_sid].get("updated_at")},
            "pre_hash": dst_pre_hash, "post_hash": None, "action": "fast_forward", "mode": "copy",
            "status": "committed", "files": {"backup_jsonl": backup_jsonl, "dst_jsonl": to_p},
            "logical_id": la, "switch_event_ids": [],
        }

        expected_post_hash = None
        tmp_p = None
        try:
            with open(to_p, "rb") as fb:
                orig_bytes = fb.read()
            orig_text = orig_bytes.decode("utf-8", errors="surrogateescape")
            body = orig_text
            if body and not body.endswith("\n"):
                body += "\n"
            body += "".join(x + "\n" for x in extra_lines)
            fd, tmp_p = tempfile.mkstemp(dir=os.path.dirname(to_p), prefix=".wbt-ff-", suffix=".tmp")
            with os.fdopen(fd, "w", encoding="utf-8", errors="surrogateescape", newline="\n") as tf:
                tf.write(body)
                tf.flush()
                with contextlib.suppress(OSError):
                    os.fsync(tf.fileno())
            expected_post_hash = _fingerprint_file(tmp_p, mask, with_raw=False)[0]

            # 在覆盖目标 JSONL 之前先把批次预写进 lineage.db（status='committing'，与 _recover_prepared_inner 识别一致），
            # 确保覆盖后任意时刻崩溃都有 backup_jsonl / pre_hash / post_hash / dst_sid 可查并恢复确认。
            item["post_hash"] = expected_post_hash
            con_l = _open_lineage(True)
            try:
                con_l.execute("BEGIN IMMEDIATE")
                con_l.execute(
                    "INSERT OR REPLACE INTO op_batch"
                    "(id, op_id, kind, mode, status, from_uid, to_uid, from_label, to_label, to_name,"
                    " created_at, status_label, summary_json, manifest_path, warnings_json, expected_json) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (op_id, op_id, "fast_forward", "copy", "committing", item["from_uid"], item["to_uid"],
                     _label_for_uid(item["from_uid"], uid_map), _label_for_uid(item["to_uid"], uid_map),
                     _label_for_uid(item["to_uid"], uid_map), now_i, "快进提交中",
                     _j({"appended": len(extra_lines), "written": 1}), mpath, "[]",
                     _j({"items": [{"dst_sid": to_sid, "to_uid": item["to_uid"]}]})),
                )
                con_l.execute(
                    "INSERT OR REPLACE INTO op_item"
                    "(item_id, id, op_id, src_sid, dst_sid, sid, action, status, from_uid, to_uid, title,"
                    " pre_row_json, post_row_json, pre_hash, post_hash, switch_ids_json, files_json, extras_json) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (op_id + "-000", op_id, op_id, from_sid, to_sid, to_sid, "fast_forward", "committing",
                     item["from_uid"], item["to_uid"], item["title"], _j(item["pre_row_json"]),
                     _j(item["post_row_json"]), dst_pre_hash, expected_post_hash, "[]", _j(item["files"]), "{}"),
                )
                con_l.execute("COMMIT")
            except Exception as e:
                with contextlib.suppress(Exception):
                    con_l.execute("ROLLBACK")
                con_l.close()
                _raise("DB_ERROR", "快进预写账本失败，已中止覆盖（原文件未改动）：%s" % e)
            con_l.close()

            os.replace(tmp_p, to_p)
            tmp_p = None
        except Exception as e:
            if tmp_p and os.path.exists(tmp_p):
                with contextlib.suppress(OSError):
                    os.remove(tmp_p)
            # 若账本已预写而覆盖失败，标记批次 failed，避免后续恢复误标 committed。
            with contextlib.suppress(Exception):
                con_fb = _open_lineage(True)
                try:
                    con_fb.execute("UPDATE op_batch SET status='failed', status_label='快进未完成（原文件未改动或已恢复）' WHERE op_id=? AND status IN ('prepared','committing')", (op_id,))
                    con_fb.commit()
                finally:
                    con_fb.close()
            if _is_tool_error(e):
                raise
            _raise("WRITE_FAILED", "快进写入目标转录失败，原文件保持不变：%s" % e)

        post_hash, _post_seq, post_inf = _fingerprint_file(to_p, mask, with_raw=False)
        item["post_hash"] = post_hash or expected_post_hash
        item["post_row_json"] = {"user_id": rows[to_sid].get("user_id"), "updated_at": max(t_ms, rows[from_sid].get("updated_at") or 0)}
        manifest_warnings = []
        # 快进覆盖目标 JSONL 后同步 sessions.updated_at，便于客户端侧边栏感知追加（不动 created_at）。
        try:
            con_w_u = _open_workbuddy_rw(5)
            try:
                con_w_u.execute("UPDATE sessions SET updated_at=? WHERE id=?", (item["post_row_json"]["updated_at"], to_sid))
            finally:
                con_w_u.close()
        except Exception as e:
            manifest_warnings.append("目标会话 updated_at 更新失败（不影响快进内容）：%s" % e)
        manifest = {
            "version": 3, "op_id": op_id, "kind": "fast_forward", "mode": "fast_forward",
            "created_at": now_i, "committed_at": now_i, "committed_ts": time.time(),
            "from": {"uid": rows[from_sid].get("user_id"), "name": _label_for_uid(rows[from_sid].get("user_id"), uid_map)},
            "to": {"uid": rows[to_sid].get("user_id"), "name": _label_for_uid(rows[to_sid].get("user_id"), uid_map)},
            "session_ids": [from_sid], "sessions": [{"id": to_sid, "title": _display_title(rows[to_sid])}],
            "moved": 0, "copied": 0, "written": 1, "skipped": 0, "skipped_items": [],
            "switch_event_ids": [], "moved_spaces": [], "merged_spaces": [], "skipped_spaces": [],
            "copied_spaces": [], "automation_ids": [], "automation_items": [], "items": [item],
            "files_created": [], "db_backup": None, "warnings": list(manifest_warnings), "rolled_back_at": None,
            "appended_lines": len(extra_lines),
            "report": "已将 %s 领先的 %d 行同步追加到副本 %s（原文件已备份）" % (from_sid[:8], len(extra_lines), to_sid[:8]),
        }
        con_l = _open_lineage(True)
        try:
            con_l.execute("BEGIN IMMEDIATE")
            con_l.execute(
                "INSERT OR REPLACE INTO op_batch"
                "(id, op_id, kind, mode, status, from_uid, to_uid, from_label, to_label, to_name,"
                " created_at, committed_at, status_label, summary_json, manifest_path, warnings_json) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (op_id, op_id, "fast_forward", "copy", "committed", item["from_uid"], item["to_uid"],
                 manifest["from"]["name"], manifest["to"]["name"], manifest["to"]["name"],
                 now_i, now_i, "已快进同步", _j({"appended": len(extra_lines), "written": 1}), mpath, _j(manifest_warnings)),
            )
            con_l.execute(
                "INSERT OR REPLACE INTO op_item"
                "(item_id, id, op_id, src_sid, dst_sid, sid, action, status, from_uid, to_uid, title,"
                " pre_row_json, post_row_json, pre_hash, post_hash, switch_ids_json, files_json, extras_json) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (op_id + "-000", op_id, op_id, from_sid, to_sid, to_sid, "fast_forward", "committed",
                 item["from_uid"], item["to_uid"], item["title"], _j(item["pre_row_json"]),
                 _j(item["post_row_json"]), dst_pre_hash, post_hash, "[]", _j(item["files"]), "{}"),
            )
            con_l.execute(
                "UPDATE instance SET content_hash=?, fp_mask_hash=NULL, file_mtime=?, file_size=?, messages=?, updated_at_iso=? WHERE sid=?",
                (post_hash, post_inf.get("mtime"), post_inf.get("size_bytes"), post_inf.get("messages", 0), now_i, to_sid),
            )
            _insert_event(con_l, event_key="op:%s:ff" % op_id, logical_id=la, type_="fast_forward",
                          from_uid=item["from_uid"], from_label=manifest["from"]["name"],
                          to_uid=item["to_uid"], to_label=manifest["to"]["name"],
                          sid=to_sid, src_sid=from_sid, dst_sid=to_sid, confidence="observed",
                          ref=os.path.basename(mpath), op_id=op_id,
                          description="将领先副本 %s 追加同步到 %s（新增 %d 行）" % (from_sid[:8], to_sid[:8], len(extra_lines)))
            con_l.execute("COMMIT")
        except Exception as e:
            with contextlib.suppress(Exception):
                con_l.execute("ROLLBACK")
            # 元数据收尾失败：文件已快进成功且账本中已有 committing 预写（恢复器可凭 post_hash 确认提交），绝不把已写入说成失败回滚。
            manifest_warnings.append("快进已写入文件，但账本收尾未完成（可由恢复机制确认）：%s" % e)
        finally:
            con_l.close()
        manifest["warnings"] = manifest_warnings
        manifest_path_out = mpath
        try:
            _write_json_atomic(mpath, manifest)
        except Exception as e:
            manifest_warnings.append("快进已提交成功，但清单文件写入失败（不影响快进结果与按批次回滚）：%s" % e)
            manifest["warnings"] = manifest_warnings
            manifest_path_out = ""
        return {
            "ok": True, "result": "FAST_FORWARDED", "op_id": op_id, "from_sid": from_sid, "to_sid": to_sid,
            "appended": len(extra_lines), "appended_lines": len(extra_lines), "pre_hash": dst_pre_hash,
            "post_hash": post_hash, "report": manifest["report"], "manifest": manifest_path_out,
            "manifest_path": manifest_path_out,
            "manifest_data": manifest, "warnings": manifest_warnings,
        }


# ---------------------------------------------------------------------------
# 回滚 rollback（v3 批次 + v2 旧清单）
# ---------------------------------------------------------------------------

def _op_items_for_batch(con_l, b):
    oid = b.get("op_id") or b.get("id")
    cur = con_l.execute("SELECT * FROM op_item WHERE COALESCE(op_id, id)=? ORDER BY item_id", (oid,))
    out = []
    for r in cur.fetchall():
        d = _row_dict(cur, r)
        sw = _loads(d.get("switch_ids_json"), [])
        fl = _loads(d.get("files_json"), {})
        out.append({
            "src_sid": d.get("src_sid"), "dst_sid": d.get("dst_sid") or d.get("sid"),
            "from_uid": d.get("from_uid"), "to_uid": d.get("to_uid"), "title": d.get("title") or "",
            "action": d.get("action"), "status": d.get("status"),
            "pre_row_json": _loads(d.get("pre_row_json"), {}), "post_row_json": _loads(d.get("post_row_json"), {}),
            "pre_hash": d.get("pre_hash"), "post_hash": d.get("post_hash"),
            "switch_event_ids": sw, "files": fl, "extras": _loads(d.get("extras_json"), {}),
            "item_id": d.get("item_id"), "reason": d.get("error") or "",
        })
    return out


def _is_subpath(target_real, root_real):
    try:
        t = os.path.normcase(os.path.realpath(target_real))
        r = os.path.normcase(os.path.realpath(root_real))
        if t == r:
            return True
        return os.path.commonpath([t, r]) == r
    except (ValueError, OSError):
        return False


def _assert_manifest_path_allowed(mpath):
    """迁移清单仅允许位于工具箱 backups 目录根下的 migrate-*.json，拒绝任意路径清单。"""
    if not mpath or not isinstance(mpath, str):
        _raise("BAD_MANIFEST", "迁移清单路径为空或格式无效")
    ap = os.path.abspath(mpath)
    rp = os.path.realpath(ap)
    rb = os.path.realpath(backups_dir())
    base = os.path.basename(rp)
    if os.path.dirname(rp) != rb or not (base.startswith("migrate-") and base.endswith(".json")):
        _raise("BAD_MANIFEST", "出于安全考虑，仅允许回滚工具箱备份目录内的迁移清单（backups/migrate-*.json）")
    return ap


def _resolve_rollback_source(ref):
    ref = ref or {}
    con_l = _open_lineage(True)
    try:
        b = None
        if ref.get("op_id"):
            cur = con_l.execute("SELECT * FROM op_batch WHERE COALESCE(op_id, id)=?", (str(ref["op_id"]),))
            b = _row_dict(cur, cur.fetchone())
            if not b:
                _raise("BATCH_NOT_FOUND", "未找到批次 %s" % ref["op_id"])
        mpath = ref.get("manifest")
        m = None
        if mpath:
            mpath = _assert_manifest_path_allowed(mpath)
            m = _read_json(mpath, None)
            if not isinstance(m, dict):
                _raise("BAD_MANIFEST", "迁移清单不存在或格式无效：%s" % mpath)
            if not b and m.get("op_id"):
                cur = con_l.execute("SELECT * FROM op_batch WHERE COALESCE(op_id, id)=?", (m["op_id"],))
                b = _row_dict(cur, cur.fetchone())
        elif not b:
            # 兜底：最近一个未完整回滚的批次或清单。
            cur = con_l.execute(
                "SELECT * FROM op_batch WHERE status IN ('committed','partial') ORDER BY created_at DESC LIMIT 1"
            )
            b = _row_dict(cur, cur.fetchone())
            if not b:
                files = sorted(glob.glob(os.path.join(backups_dir(), "migrate-*.json")), reverse=True)
                for f in files:
                    mm = _read_json(f, None)
                    if isinstance(mm, dict) and not mm.get("rolled_back_at"):
                        mpath, m = _assert_manifest_path_allowed(f), mm
                        break
        if b:
            items = _op_items_for_batch(con_l, b)
            bm_path = b.get("manifest_path")
            if m is None and bm_path and _is_subpath(bm_path, backups_dir()):
                try:
                    mpath = _assert_manifest_path_allowed(bm_path)
                    m = _read_json(mpath, {}) or {}
                except Exception:
                    mpath, m = bm_path, {}
            if not items and isinstance(m, dict) and m.get("items"):
                items = list(m.get("items") or [])
            return "v3", b, items, m or {}, mpath or b.get("manifest_path")
        if m is None:
            _raise("NO_MANIFEST", "没有可回滚的迁移批次或清单")
        # v3 或声明了 op_id 的清单必须在 op_batch 登记，绝不退化为信任 JSON 的 legacy 回滚。
        try:
            mver = int(m.get("version") or 0)
        except (TypeError, ValueError):
            mver = 0
        if m.get("op_id") or mver >= 3:
            _raise("BATCH_NOT_FOUND", "该清单声明了批次信息但未在本地数据库登记，已拒绝按旧清单回滚；请从批次列表按批次 ID 回滚")
        return "legacy", None, [], m, mpath
    finally:
        con_l.close()


def _restore_backup_file(backup_path, target_path):
    """用 backup_path 覆盖 target_path；覆盖前先把 target_path 当前内容备份为 <target>.pre-restore-<stamp>。

    备份或覆盖失败时抛错并清理临时文件（保留原目标文件与 pre-restore 备份，绝不静默丢失当前内容）。
    """
    if not backup_path or not os.path.isfile(backup_path) or not target_path:
        return False
    ensure_dir(os.path.dirname(target_path) or ".")
    t_lp = _win_lp(target_path)
    tmp = target_path + ".wbt-restore-" + uuid.uuid4().hex[:8]
    pre_bak = None
    btmp = None
    try:
        if os.path.isfile(t_lp):
            pre_bak = "%s.pre-restore-%s" % (target_path, _stamp())
            btmp = pre_bak + ".tmp"
            shutil.copy2(t_lp, _win_lp(btmp))
            os.replace(_win_lp(btmp), _win_lp(pre_bak))
        shutil.copy2(backup_path, _win_lp(tmp))
        os.replace(_win_lp(tmp), t_lp)
        return True
    except Exception:
        with contextlib.suppress(OSError):
            if os.path.exists(_win_lp(tmp)):
                os.remove(_win_lp(tmp))
        if btmp:
            with contextlib.suppress(OSError):
                if os.path.exists(_win_lp(btmp)):
                    os.remove(_win_lp(btmp))
        raise


def _stat_signature(path):
    if not path:
        return None
    try:
        if not os.path.isfile(_win_lp(path)):
            return None
        st = os.stat(_win_lp(path))
        return (st.st_size, st.st_mtime_ns)
    except OSError:
        return None


def _plan_v3_items(con_w, items, batch_kind):
    plans = []
    for it in items:
        act = it.get("action") or ""
        sid = it.get("dst_sid") if act in ("copy", "fast_forward", "overwrite_clone") else it.get("src_sid")
        sid = sid or it.get("src_sid")
        title = it.get("title") or sid
        fl = it.get("files") or {}
        p_known = fl.get("dst_jsonl")
        if not p_known or not os.path.isfile(_win_lp(p_known)):
            p_known = _find_jsonl(sid) if sid else None
        base = {"sid": sid, "dst_sid": it.get("dst_sid"), "src_sid": it.get("src_sid"),
                "title": title, "item_action": "noop", "item_action_label": ITEM_ACTION_LABELS["noop"],
                "reason": "", "_it": it, "_jsonl_path": p_known, "_jsonl_stat": _stat_signature(p_known)}
        if it.get("status") in ("skipped", "rolled_back", "noop") or act in ("skip", "blocked", "noop"):
            base["reason"] = it.get("reason") or "原批次未实际写入此项，无需回滚"
            plans.append(base)
            continue
        if batch_kind == "fast_forward" or act == "fast_forward":
            dst = it.get("dst_sid") or it.get("src_sid")
            ch = _compute_for_sids(dst, extra_sids=(it.get("src_sid"), dst), jsonl_path=p_known)[0]
            if it.get("post_hash") and ch and ch == it.get("post_hash") and os.path.isfile(fl.get("backup_jsonl") or ""):
                base.update({"item_action": "restore_fast_forward",
                             "item_action_label": ITEM_ACTION_LABELS["restore_fast_forward"],
                             "reason": "目标副本指纹未再变化，可从备份恢复", "_cur_hash": ch})
            else:
                base.update({"item_action": "skip_changed", "item_action_label": ITEM_ACTION_LABELS["skip_changed"],
                             "reason": "目标副本在快进后又有改动或备份缺失，不覆盖"})
            plans.append(base)
            continue
        if act == "overwrite_clone":
            dst = it.get("dst_sid")
            ch = _compute_for_sids(dst, extra_sids=(it.get("src_sid"), dst), jsonl_path=p_known)[0]
            if it.get("post_hash") and ch and ch == it.get("post_hash") and os.path.isfile(fl.get("backup_jsonl") or ""):
                base.update({"item_action": "restore_overwrite", "item_action_label": "恢复覆盖前克隆文件",
                             "reason": "目标克隆未再变化，可还原覆盖前内容"})
            else:
                base.update({"item_action": "skip_changed", "item_action_label": ITEM_ACTION_LABELS["skip_changed"],
                             "reason": "覆盖后的目标克隆又有新对话或备份缺失，已保留当前版本"})
            plans.append(base)
            continue

        row = None
        cur = con_w.execute("SELECT * FROM sessions WHERE id=?", (sid,)) if sid else None
        if cur:
            row = _row_dict(cur, cur.fetchone())
        alive = bool(row) and (row.get("deleted_at") in (None, -1, "-1", ""))
        if act == "move":
            from_u = it.get("from_uid") or (it.get("pre_row_json") or {}).get("user_id")
            to_u = it.get("to_uid") or (it.get("post_row_json") or {}).get("user_id")
            if not alive or row.get("user_id") != to_u:
                base.update({"item_action": "skip_moved_on", "item_action_label": ITEM_ACTION_LABELS["skip_moved_on"],
                             "reason": "当前已不在目标账号（可能已再次迁移），不强拽回"})
            else:
                cur_h = _compute_for_sids(sid, extra_sids=(it.get("src_sid"),), jsonl_path=p_known)[0]
                post_h = it.get("post_hash")
                if post_h and cur_h and cur_h == post_h:
                    base.update({"item_action": "revert_move", "item_action_label": ITEM_ACTION_LABELS["revert_move"],
                                 "reason": "归属将精确退回 %s，空间与模型切换记录同步还原" % (from_u or "")[:10]})
                elif cur_h is None:
                    base.update({"item_action": "skip_changed", "item_action_label": ITEM_ACTION_LABELS["skip_changed"],
                                 "reason": "目标转录文件缺失或无法读取，已保护跳过撤回"})
                else:
                    base.update({"item_action": "clone_to_source",
                                 "item_action_label": ITEM_ACTION_LABELS["clone_to_source"],
                                 "reason": ("缺少迁移后指纹校验记录或" if not post_h else "") +
                                           "目标账号在移动后有新内容：另存最新内容恢复副本到原账号，目标侧会话保留不动"})
        elif act == "copy":
            to_u = it.get("to_uid") or (it.get("post_row_json") or {}).get("user_id")
            if not row or not alive:
                base.update({"item_action": "noop", "item_action_label": ITEM_ACTION_LABELS["noop"],
                             "reason": "目标副本已不存在或已处于软删回收状态"})
            elif row.get("user_id") != to_u:
                base.update({"item_action": "skip_moved_on", "item_action_label": ITEM_ACTION_LABELS["skip_moved_on"],
                             "reason": "副本已被移动到其它账号，不跨账号清理"})
            else:
                cur_h = _compute_for_sids(sid, extra_sids=(it.get("src_sid"), sid), jsonl_path=p_known)[0]
                post_h = it.get("post_hash")
                if post_h and cur_h and cur_h == post_h:
                    base.update({"item_action": "recycle_clone", "item_action_label": ITEM_ACTION_LABELS["recycle_clone"],
                                 "reason": "副本内容未再变化：DB 软删除并将转录与附属文件移入 recycle 目录（可恢复）"})
                else:
                    base.update({"item_action": "keep_changed", "item_action_label": ITEM_ACTION_LABELS["keep_changed"],
                                 "reason": "目标副本在复制后已有新对话（或缺少迁移后指纹校验记录），已保留未清理"})
        else:
            base.update({"reason": "未知或不支持的批次项动作：" + str(act)})
        plans.append(base)
    return plans


def _move_session_files_to_recycle(sid, op_id, path_hint=None):
    """将 JSONL、附属目录、acp 文件移动到 recycle/<op_id>/ 下，返回 (moved_pairs, warnings)。"""
    moved_pairs = []
    warns = []
    rdir = os.path.join(data_dir(), "recycle", op_id)
    ensure_dir(rdir)
    p = path_hint if (path_hint and os.path.isfile(_win_lp(path_hint))) else _find_jsonl(sid)
    candidates = []
    if p:
        candidates.append(p)
        candidates.append(os.path.join(os.path.dirname(p), sid))
        candidates.append(os.path.join(os.path.dirname(p), sid + ".acp-session.json"))
    for src in candidates:
        if src and os.path.exists(_win_lp(src)):
            try:
                ensure_dir(rdir)
                dst = os.path.join(rdir, os.path.basename(src.rstrip("\\/")))
                if os.path.exists(_win_lp(dst)):
                    dst = os.path.join(rdir, uuid.uuid4().hex[:6] + "-" + os.path.basename(src))
                _move_path(src, dst)
                moved_pairs.append((dst, src))
            except Exception as e:  # noqa: BLE001
                warns.append("会话 %s 的文件 %s 移动回收区失败（DB 已软删，文件保留原处）：%s" % (sid[:10], os.path.basename(src), e))
    return moved_pairs, warns


def _restore_moved_pairs(moved_pairs):
    """把已移入回收区的文件移回原位；返回失败列表（不静默吞错）供调用方写入 warnings / compensation_errors。"""
    failures = []
    for dst, orig in reversed(moved_pairs or []):
        if os.path.exists(_win_lp(dst)):
            try:
                ensure_dir(os.path.dirname(orig))
                _move_path(dst, orig)
            except Exception as e:  # noqa: BLE001
                failures.append({"path": orig, "recycle_path": dst, "action": "restore_recycled_file", "error": str(e)})
    return failures


def _restore_memory_connectors(m, warnings, to_uid, mpath=None):
    """回滚记忆/连接器：先备份当前文件，再按 mtime 保守恢复；严格限制可写目录与备份来源目录。"""
    committed_ts = float(m.get("committed_ts") or 0) or _iso_to_ts(m.get("committed_at") or m.get("created_at"))
    now_s = time.time()
    file_mtime = None
    if mpath and os.path.isfile(mpath):
        try:
            file_mtime = os.path.getmtime(mpath)
        except OSError:
            file_mtime = None
    # committed_ts 来自清单本身，不可信时（未来时间或晚于清单落盘时间）回退到清单文件 mtime，防绕过 mtime 保护。
    if file_mtime is not None and (not committed_ts or committed_ts > now_s + 60 or committed_ts > file_mtime + 5):
        committed_ts = file_mtime
    elif not committed_ts or committed_ts > now_s + 60:
        committed_ts = now_s
    mem_root = os.path.realpath(os.path.join(workbuddy_root(), "memory"))
    conn_root = os.path.realpath(os.path.join(workbuddy_root(), "connectors"))
    bak_root = os.path.realpath(backups_dir())
    stamp = _stamp()
    bdir = ensure_dir(os.path.join(backups_dir(), "pre-rollback-" + stamp))

    def _restore_one(target, backup, existed_before):
        if not target or not isinstance(target, str):
            return
        t_real = os.path.realpath(target)
        if not (_is_subpath(t_real, mem_root) or _is_subpath(t_real, conn_root)) or t_real in (mem_root, conn_root):
            warnings.append("已拒绝越界恢复目标文件（不在记忆/连接器目录内）：%s" % target)
            return
        if backup:
            if not isinstance(backup, str) or not _is_subpath(os.path.realpath(backup), bak_root):
                warnings.append("已拒绝越界备份来源（不在工具箱备份目录内）：%s" % str(backup))
                return
        try:
            if os.path.isfile(target) and committed_ts and os.path.getmtime(target) > committed_ts + 0.02:
                # 仍先备份当前版本供用户追查。
                bkp = os.path.join(bdir, os.path.basename(target))
                shutil.copy2(target, bkp)
                warnings.append("批次后目标文件 %s 又有新变更，已保留当前版本（原快照仍在备份目录）" % os.path.basename(target))
                return
            if backup and os.path.isfile(backup):
                if os.path.isfile(target):
                    shutil.copy2(target, os.path.join(bdir, os.path.basename(target)))
                _restore_backup_file(backup, target)
            elif not existed_before and os.path.isfile(target):
                shutil.copy2(target, os.path.join(bdir, os.path.basename(target)))
                _move_to_recycle(target, "memory-connectors")
        except OSError as e:
            warnings.append("恢复文件 %s 失败：%s" % (target, e))

    mem_recs = []
    if isinstance(m.get("memory"), dict):
        mem_recs.append(m["memory"])
    for r in m.get("memory_records") or []:
        if isinstance(r, dict) and all(r is not x for x in mem_recs):
            mem_recs.append(r)
    for rec in mem_recs:
        _restore_one(rec.get("target_file"), rec.get("backup"), rec.get("existed_before", True))

    conn_recs = []
    if isinstance(m.get("connectors"), dict):
        conn_recs.append(m["connectors"])
    for r in m.get("connector_records") or []:
        if isinstance(r, dict):
            conn_recs.append(r)
    for rec in conn_recs:
        for item in rec.get("files") or []:
            if not isinstance(item, dict):
                continue
            fname = item.get("file")
            if fname and (os.path.basename(str(fname)) != str(fname) or ".." in str(fname)):
                warnings.append("已拒绝带路径分隔符的连接器文件名：%s" % str(fname))
                continue
            target = item.get("target_file") or item.get("path")
            if not target and fname:
                target = os.path.join(conn_root, str(to_uid or ""), str(fname))
            _restore_one(target, item.get("backup"), item.get("existed_before", True))


def _restore_cloud_mapping(cm_recs, reverted_sids, warnings):
    if not reverted_sids:
        return
    reverted_set = set(reverted_sids)
    for cm in cm_recs or []:
        if not isinstance(cm, dict):
            continue
        for db_rec in cm.get("dbs") or []:
            name = db_rec.get("name")
            if not name or not isinstance(name, str):
                continue
            if os.path.basename(name) != name or not (name.startswith("edge-sync-mapping") and name.endswith(".db")):
                warnings.append("已拒绝越界云端映射数据库名：%s" % name)
                continue
            matches = [p for p in glob.glob(os.path.join(workbuddy_root(), name))
                       if os.path.dirname(os.path.realpath(p)) == os.path.realpath(workbuddy_root())]
            if not matches:
                continue
            con = None
            try:
                con = sqlite3.connect(matches[0], timeout=10, isolation_level=None)
                con.execute("PRAGMA busy_timeout=10000")
                con.execute("BEGIN IMMEDIATE")
                for mr in db_rec.get("mapping_rows") or []:
                    if not mr or mr[0] not in reverted_set:
                        continue
                    exists = con.execute("SELECT 1 FROM edge_sync_mapping WHERE session_id=? LIMIT 1", (mr[0],)).fetchone()
                    if exists:
                        continue  # 已有新通道行，跳过避免 UNIQUE/双通道冲突。
                    con.execute("INSERT OR IGNORE INTO edge_sync_mapping(session_id, conversation_id, msg_channel, created_at) VALUES (?,?,?,?)",
                                tuple(mr[:4]))
                if db_rec.get("has_image_table") and db_rec.get("image_rows"):
                    for ir in db_rec["image_rows"]:
                        if ir and ir[2] in reverted_set and len(ir) >= 4:
                            con.execute("INSERT OR IGNORE INTO edge_sync_image_mapping(blob_id, cos_uri, session_id, created_at) VALUES (?,?,?,?)",
                                        tuple(ir[:4]))
                con.execute("COMMIT")
            except sqlite3.Error as e:
                if con is not None:
                    with contextlib.suppress(Exception):
                        con.execute("ROLLBACK")
                warnings.append("恢复云端映射 %s 失败：%s" % (name, e))
            finally:
                if con is not None:
                    con.close()


def _rollback_spaces_automations(con_w, m, reverted_sids, from_uid, to_uid, warnings, legacy_ids=None,
                                 sp_from_map=None, sid_from_map=None):
    t_ms = now_ms()
    tables = _tables(con_w)
    reverted_set = set(reverted_sids or [])
    sp_from_map = sp_from_map or {}
    sid_from_map = sid_from_map or {}
    spaces_rev = 0

    def _sp_cur_owner(sid_sp):
        r = con_w.execute("SELECT user_id FROM spaces WHERE id=?", (sid_sp,)).fetchone() if "spaces" in tables else None
        return r[0] if r and r[0] else None

    for entry in m.get("moved_spaces") or []:
        spid = entry if isinstance(entry, str) else (entry.get("id") or entry.get("space_id") if isinstance(entry, dict) else None)
        if not spid or "spaces" not in tables:
            continue
        cur_owner = _sp_cur_owner(spid) or to_uid
        orig_from = sp_from_map.get(spid) or from_uid
        if not orig_from:
            continue
        # NOT EXISTS 保护目标侧未回退仍引用该空间的会话不被夺走空间归属。
        cur = con_w.execute(
            "UPDATE spaces SET user_id=?, updated_at=? WHERE id=? AND user_id=? AND NOT EXISTS ("
            "SELECT 1 FROM sessions WHERE space_id=? AND user_id=? AND " + LIVE_SQL + ")",
            (orig_from, t_ms, spid, cur_owner, spid, cur_owner),
        )
        spaces_rev += cur.rowcount
    for mg in m.get("merged_spaces") or []:
        if not isinstance(mg, dict) or "spaces" not in tables:
            continue
        src_sp, dst_sp = mg.get("source_space"), mg.get("target_space")
        mg_members = mg.get("session_ids") or []
        mg_from = sp_from_map.get(src_sp)
        if not mg_from:
            for msid in mg_members:
                if sid_from_map.get(msid):
                    mg_from = sid_from_map[msid]
                    break
        mg_from = mg_from or from_uid
        sids_in = [s for s in mg_members if s in reverted_set]
        if sids_in and src_sp and dst_sp:
            # 按会话实际回退归属的 from_uid 分组分片更新（兼容多来源合并移动）。
            by_from = collections.defaultdict(list)
            for s in sids_in:
                by_from[sid_from_map.get(s) or mg_from].append(s)
            for f_uid, f_sids in by_from.items():
                for chunk in _batched(f_sids, 400):
                    ph = ",".join("?" * len(chunk))
                    con_w.execute(
                        "UPDATE sessions SET space_id=? WHERE space_id=? AND user_id=? AND id IN (%s)" % ph,
                        [src_sp, dst_sp, f_uid] + chunk,
                    )
        if src_sp:
            sp_owner = _sp_cur_owner(src_sp) or mg_from
            con_w.execute("UPDATE spaces SET deleted_at=?, updated_at=? WHERE id=? AND user_id=?",
                          (mg.get("deleted_at_before"), t_ms, src_sp, sp_owner))
            if "space_folders" in tables and mg.get("folders_before"):
                fcols = _cols(con_w, "space_folders")
                for row_f in mg["folders_before"]:
                    if len(row_f) < 4:
                        continue
                    fd = dict(zip(("path", "sort_order", "type", "display_name"), row_f[:4]))
                    fd["space_id"] = src_sp
                    con_w.execute(
                        "INSERT OR IGNORE INTO space_folders(%s) VALUES (%s)" % (",".join(fcols), ",".join("?" * len(fcols))),
                        [fd.get(c) for c in fcols],
                    )
                if mg.get("target_paths_before") is not None:
                    warnings.append("合并空间回退已保守保留目标侧冗余空文件夹，未删除任何文件夹记录")
    # 复制批次新建的目标空间：无其它存活会话时软删。
    copied_spaces_soft = 0
    for entry in m.get("copied_spaces") or []:
        spid = entry if isinstance(entry, str) else (entry.get("id") or entry.get("space_id") if isinstance(entry, dict) else None)
        if not spid or "spaces" not in tables:
            continue
        has_other = con_w.execute(
            "SELECT 1 FROM sessions WHERE space_id=? AND " + LIVE_SQL + " LIMIT 1", (spid,)
        ).fetchone()
        cur_owner = _sp_cur_owner(spid) or to_uid
        if not has_other and cur_owner:
            copied_spaces_soft += con_w.execute(
                "UPDATE spaces SET deleted_at=?, updated_at=? WHERE id=? AND user_id=?",
                (t_ms, t_ms, spid, cur_owner),
            ).rowcount
    if copied_spaces_soft:
        warnings.append("本批新建的 %d 个目标空间已软删隐藏（文件夹保留，可在空间管理中整理）" % copied_spaces_soft)

    if "automations" in tables and "owner_user_id" in _cols(con_w, "automations"):
        auto_items = m.get("automation_items") or []
        if auto_items:
            for ai in auto_items:
                if isinstance(ai, dict) and ai.get("id"):
                    orig_owner = from_uid if legacy_ids is not None else (ai.get("owner_user_id") or ai.get("from_uid") or from_uid)
                    target_cur_owner = ai.get("to_uid") or to_uid
                    if orig_owner:
                        con_w.execute("UPDATE automations SET owner_user_id=? WHERE id=? AND owner_user_id=?",
                                      (orig_owner, ai["id"], target_cur_owner))
        else:
            aids = m.get("automation_ids") or []
            if aids and from_uid and to_uid:
                for chunk in _batched(aids, 400):
                    ph = ",".join("?" * len(chunk))
                    con_w.execute(
                        "UPDATE automations SET owner_user_id=? WHERE id IN (%s) AND owner_user_id=?" % ph,
                        [from_uid] + chunk + [to_uid],
                    )
    return spaces_rev


def _clone_to_source_exec(con_w, cur_row, from_uid, lid, st, pre_title_suffix, placed_files):
    t_ms = now_ms()
    new_dict = dict(cur_row)
    new_dict.update({
        "id": st["dst_jsonl"] and os.path.splitext(os.path.basename(st["dst_jsonl"]))[0],
        "user_id": from_uid, "created_at": t_ms, "updated_at": t_ms, "last_activity_at": t_ms,
        "unread": 0, "space_id": _map_space_id(con_w, from_uid, cur_row.get("space_id")),
        "title": (cur_row.get("title") or "") + pre_title_suffix,
    })
    if cur_row.get("custom_title") is not None:
        new_dict["custom_title"] = (cur_row.get("custom_title") or "") + pre_title_suffix
    else:
        new_dict["custom_title"] = new_dict["title"]
    if src_status_busy(new_dict.get("status")):
        new_dict["status"] = "completed"
    cols = list(new_dict.keys())
    con_w.execute(
        "INSERT INTO sessions(%s) VALUES (%s)" % (",".join(cols), ",".join("?" * len(cols))),
        [new_dict[c] for c in cols],
    )
    _place_staged_files(st, placed_files)
    return new_dict


def src_status_busy(status):
    return str(status or "").lower() in _BUSY_STATUS_LOWER


_SP_AUTO_KEYS = ("moved_spaces", "merged_spaces", "copied_spaces", "automation_ids", "automation_items")


def _rollback_v3(batch, items, m, mpath, dry_run):
    m = dict(m or {})
    # 批级空间/自动化明细优先取 op_batch.summary_json（防 manifest 未落盘或被清理导致漏回滚空间），manifest 兜底。
    db_summ = _loads(batch.get("summary_json"), {}) or {}
    if not isinstance(db_summ, dict):
        db_summ = {}
    m_eff = dict(m)
    for k in _SP_AUTO_KEYS:
        if k in db_summ and isinstance(db_summ[k], list):
            m_eff[k] = db_summ[k]
    space_auto_known = (any(k in db_summ for k in _SP_AUTO_KEYS)
                        or (isinstance(m, dict) and "moved_spaces" in m))
    space_auto_unknown = not space_auto_known

    oid = batch.get("op_id") or batch.get("id")
    batch_kind = batch.get("kind") or m_eff.get("kind") or "transfer"
    con_w = _open_workbuddy_ro()
    try:
        plan_items = _plan_v3_items(con_w, items, batch_kind)
    finally:
        con_w.close()

    action_to_counter = {
        "revert_move": "reverted", "recycle_clone": "recycled", "clone_to_source": "conflict_copied",
        "keep_changed": "kept_changed", "skip_moved_on": "skipped", "skip_changed": "skipped", "noop": "noop",
        "restore_fast_forward": "reverted", "restore_overwrite": "reverted",
    }

    def _recount():
        c = {"reverted": 0, "recycled": 0, "conflict_copied": 0, "kept_changed": 0, "skipped": 0, "noop": 0}
        for pi in plan_items:
            c[action_to_counter.get(pi["item_action"], "skipped")] += 1
        return c

    counters = _recount()
    if dry_run:
        report = _rollback_report_text(counters, dry=True)
        return _rollback_result(True, True, report, counters, plan_items, oid, mpath, m_eff.get("warnings") or [],
                                batch_status=batch.get("status"),
                                extra={"spaces_rollback_complete": not space_auto_unknown})

    # 已完整回滚的批次幂等返回。
    if batch.get("status") == "rolled_back" and batch.get("rolled_back_at"):
        report = "该批次已于 %s 完整回滚，本次不重复处理" % batch["rolled_back_at"]
        return _rollback_result(True, False, report, counters, plan_items, oid, mpath, m_eff.get("warnings") or [],
                                batch_status="rolled_back")

    warnings = list(m_eff.get("warnings") or [])
    space_unapplied = False
    if space_auto_unknown:
        warnings.append("迁移清单文件缺失且账本未记录空间/自动化变更明细：若本批涉及空间/自动化变更，将不会回滚空间与自动化归属")

    # 为 clone_to_source 预生成暂存文件并预计算指纹（均在写事务外完成，写事务内不重哈希/不扫目录）。
    clone_jobs = []
    placed_files = []
    con_lc_ro = _open_lineage_ro()
    try:
        for p in plan_items:
            if p["item_action"] == "clone_to_source":
                src_sid = p["src_sid"] or p["sid"]
                con_w2 = _open_workbuddy_ro()
                try:
                    cur2 = con_w2.execute("SELECT * FROM sessions WHERE id=?", (src_sid,))
                    cur_row = _row_dict(cur2, cur2.fetchone())
                finally:
                    con_w2.close()
                if not cur_row:
                    p["item_action"] = "skip_moved_on"
                    continue
                lid = p["_it"].get("logical_id") or _logical_for_sid(con_lc_ro, src_sid)
                if not lid:
                    con_lc_w = _open_lineage(True)
                    try:
                        con_lc_w.execute("BEGIN IMMEDIATE")
                        lid = _ensure_logical_for_sid(con_lc_w, src_sid, title=cur_row.get("title") or "")
                        con_lc_w.execute("COMMIT")
                    finally:
                        con_lc_w.close()
                mask_c = _family_sids(con_lc_ro, lid) | {src_sid}
                new_sid = str(uuid.uuid4())
                st = _prepare_staging(src_sid, new_sid, lid, oid, len(clone_jobs))
                mask_c |= {new_sid}
                ph_clone = _fingerprint_file(st["stage_jsonl"], mask_c, with_raw=False)[0]
                p["_clone"] = {
                    "st": st, "new_sid": new_sid, "cur_row": cur_row, "lid": lid, "mask": mask_c,
                    "pre_hash_stage": ph_clone, "stage_stat": _stat_signature(st["stage_jsonl"]),
                }
                clone_jobs.append(p["_clone"])
    except Exception:
        _cleanup_staging([c["st"] for c in clone_jobs])
        raise
    finally:
        con_lc_ro.close()
    counters = _recount()

    def _downgrade_plan(p, new_action, reason):
        p["item_action"] = new_action
        p["item_action_label"] = ITEM_ACTION_LABELS.get(new_action, new_action)
        p["reason"] = reason

    def _stat_changed_since_plan(p, cur_path):
        snap = p.get("_jsonl_stat")
        if snap is None:
            return False  # 无快照时不误判；由 _restore_backup_file 的 pre-restore 备份兜底保护
        return _stat_signature(cur_path) != snap

    hard_skipped = 0
    reverted_sids = []
    reverted_item_plans = []
    moved_to_recycle = []
    comp_errors = []
    con_w = _open_workbuddy_rw(15)
    db_committed = False
    try:
        con_w.execute("BEGIN IMMEDIATE")
        t_ms = now_ms()
        primary_from_uid = (m_eff.get("from") or {}).get("uid") or batch.get("from_uid")
        primary_to_uid = (m_eff.get("to") or {}).get("uid") or batch.get("to_uid")
        # 若首个有效 revert 项有更明确 from/to，优先使用它。
        for p in plan_items:
            if p["item_action"] == "revert_move":
                primary_from_uid = p["_it"].get("from_uid") or (p["_it"].get("pre_row_json") or {}).get("user_id") or primary_from_uid
                primary_to_uid = p["_it"].get("to_uid") or (p["_it"].get("post_row_json") or {}).get("user_id") or primary_to_uid
                break

        # 空间/会话原始来源账号映射（多来源合并移动时按各自真实 from_uid 处理）。
        sp_from_map, sid_from_map = {}, {}
        pair_sids_map = collections.defaultdict(list)
        for p in plan_items:
            it0 = p["_it"] or {}
            f_u0 = it0.get("from_uid") or (it0.get("pre_row_json") or {}).get("user_id")
            if f_u0 and it0.get("src_sid"):
                sid_from_map[it0["src_sid"]] = f_u0
            sp0 = (it0.get("pre_row_json") or {}).get("space_id")
            if sp0 and f_u0 and sp0 not in sp_from_map:
                sp_from_map[sp0] = f_u0

        for p in plan_items:
            ia = p["item_action"]
            it = p["_it"]
            if ia == "revert_move":
                src_sid = it["src_sid"]
                pre = it.get("pre_row_json") or {}
                post_r = it.get("post_row_json") or {}
                to_u = it.get("to_uid") or primary_to_uid
                from_u = it.get("from_uid") or pre.get("user_id") or primary_from_uid
                space_v = _ensure_valid_space_for_target(con_w, from_u, pre.get("space_id"))
                # 标题保护：仅恢复 DB 当前标题仍与迁移后 post_row_json 一致的字段；用户改名则保留。
                cur_t = con_w.execute(
                    "SELECT title, custom_title FROM sessions WHERE id=? AND user_id=?", (src_sid, to_u)
                ).fetchone()
                apply_t, apply_ct = pre.get("title"), pre.get("custom_title")
                if cur_t:
                    if cur_t[0] != post_r.get("title"):
                        apply_t = cur_t[0]
                        warnings.append("会话 %s 在迁移后修改过标题，已保留回滚前的新标题（未用旧标题覆盖）" % src_sid[:10])
                    if cur_t[1] != post_r.get("custom_title"):
                        apply_ct = cur_t[1]
                cur = con_w.execute(
                    "UPDATE sessions SET user_id=?, space_id=?, updated_at=?, title=?, custom_title=? WHERE id=? AND user_id=?",
                    (from_u, space_v, pre.get("updated_at"), apply_t, apply_ct, src_sid, to_u),
                )
                if cur.rowcount != 1:
                    _raise("SESSION_CHANGED", "回滚时会话 %s 归属已变化，已整体中止本次回滚" % src_sid[:12])
                sw_ids = it.get("switch_event_ids") or it.get("switch_ids") or []
                if sw_ids and "session_model_switch_events" in _tables(con_w):
                    for sw_chunk in _batched(sw_ids, 400):
                        ph = ",".join("?" * len(sw_chunk))
                        con_w.execute(
                            "UPDATE session_model_switch_events SET user_id=? WHERE session_id=? AND id IN (%s)" % ph,
                            [from_u, src_sid] + sw_chunk,
                        )
                p["_to_uid_applied"] = to_u
                p["_from_uid_applied"] = from_u
                p["_space_id_applied"] = space_v
                reverted_sids.append(src_sid)
                pair_sids_map[(from_u, to_u)].append(src_sid)
                reverted_item_plans.append(p)
            elif ia == "clone_to_source":
                cj = p.get("_clone")
                if not cj:
                    continue
                new_row = _clone_to_source_exec(con_w, cj["cur_row"], it.get("from_uid") or primary_from_uid,
                                                cj["lid"], cj["st"], "（回滚恢复副本）", placed_files)
                cj["new_row"] = new_row
                placed_p = cj["st"].get("dst_jsonl")
                if _stat_signature(placed_p) is not None and _stat_signature(placed_p) == cj.get("stage_stat"):
                    cj["post_hash"] = cj.get("pre_hash_stage")
                else:
                    cj["post_hash"] = _fingerprint_file(placed_p, cj.get("mask"), with_raw=False)[0] if placed_p else None
                p["_from_uid_applied"] = it.get("from_uid") or primary_from_uid
                reverted_item_plans.append(p)
            elif ia == "recycle_clone":
                dst_sid = it.get("dst_sid") or p["sid"]
                to_u = it.get("to_uid") or primary_to_uid
                # TOCTOU 守卫：写事务内动文件前核对规划时 (size, mtime_ns) 快照，若客户端又写过则保护性跳过。
                j_path = p.get("_jsonl_path") or (it.get("files") or {}).get("dst_jsonl")
                if _stat_changed_since_plan(p, j_path):
                    _downgrade_plan(p, "keep_changed", "回滚执行前目标副本又有新写入，已保护保留不动（未软删、未移走文件）")
                    warnings.append("副本 %s 在回滚预演后又有新消息写入，已保护跳过回收（文件与归属均保留）" % str(dst_sid)[:10])
                    continue
                cur_rc = con_w.execute("UPDATE sessions SET deleted_at=?, updated_at=? WHERE id=? AND user_id=?",
                                       (t_ms, t_ms, dst_sid, to_u))
                if cur_rc.rowcount != 1:
                    _downgrade_plan(p, "keep_changed", "DB 软删未命中目标行（归属已变化），已跳过文件回收保护数据")
                    warnings.append("副本 %s 软删行数非 1，已跳过文件移入回收区以保护数据一致性" % str(dst_sid)[:10])
                    continue
                # 先确认 DB UPDATE 成功，再移动文件（文件失败仅记录 warning 或回滚 DB，绝不出现半移走+DB 报错状态）。
                moved, mw = _move_session_files_to_recycle(dst_sid, oid, path_hint=j_path)
                moved_to_recycle.extend(moved)
                warnings.extend(mw)
                p["_to_uid_applied"] = to_u
                reverted_item_plans.append(p)
            elif ia in ("restore_fast_forward", "restore_overwrite"):
                it_files = it.get("files") or {}
                fl_backup = it_files.get("backup_jsonl")
                target_j = it_files.get("dst_jsonl") or p.get("_jsonl_path")
                if _stat_changed_since_plan(p, target_j):
                    _downgrade_plan(p, "skip_changed", "回滚执行前目标转录文件又有新更新，已保护跳过覆盖（当前文件未改动）")
                    warnings.append("会话 %s 的目标转录在回滚前又有新更新，已跳过文件覆盖以保护新内容" % str(p["sid"])[:10])
                    continue
                if ia == "restore_overwrite":
                    tpr = (it.get("extras") or {}).get("target_pre_row") or {}
                    if tpr and target_j:
                        if tpr.get("user_id"):
                            cur_u = con_w.execute(
                                "UPDATE sessions SET title=?, custom_title=?, updated_at=? WHERE id=? AND user_id=?",
                                (tpr.get("title"), tpr.get("custom_title"), tpr.get("updated_at"), p["sid"], tpr.get("user_id")),
                            )
                        else:
                            cur_u = con_w.execute(
                                "UPDATE sessions SET title=?, custom_title=?, updated_at=? WHERE id=?",
                                (tpr.get("title"), tpr.get("custom_title"), tpr.get("updated_at"), p["sid"]),
                            )
                        if cur_u.rowcount != 1:
                            _raise("SESSION_CHANGED", "恢复覆盖前标题时会话 %s 行数异常，已整体回滚" % str(p["sid"])[:10])
                # 先做 DB 更新确认，再执行文件覆盖；覆盖失败抛错将触发 DB ROLLBACK。
                if not _restore_backup_file(fl_backup, target_j):
                    _raise("ROLLBACK_FAILED", "快进/覆盖备份文件缺失，无法恢复目标转录")
                p["_restored_target"] = target_j
                reverted_item_plans.append(p)

        # 批级空间/自动化回退（仅有实际 revert 或空间/自动化变更时）。
        any_effective = any(p["item_action"] in ("revert_move", "recycle_clone", "clone_to_source") for p in plan_items)
        has_any_sp_auto = bool(m_for_sp_non_empty(m_eff))
        space_unapplied = bool(space_auto_unknown and (any_effective or has_any_sp_auto))
        if (any_effective or has_any_sp_auto) and not space_unapplied:
            has_revert_move = any(p["item_action"] == "revert_move" for p in plan_items)
            m_for_sp = m_eff if has_revert_move else dict(m_eff, moved_spaces=[], merged_spaces=[])
            if primary_from_uid and primary_to_uid:
                _rollback_spaces_automations(con_w, m_for_sp, _uniq(reverted_sids), primary_from_uid, primary_to_uid,
                                             warnings, sp_from_map=sp_from_map, sid_from_map=sid_from_map)
        # manifest 级 switch ids 兜底（按各回退会话真实 (from_u, to_u) 分组 + 嵌套分片，避免双 IN 参数超限）。
        m_sw = _uniq(m_eff.get("switch_event_ids") or [])
        if m_sw and reverted_sids and "session_model_switch_events" in _tables(con_w):
            for (f_u, t_u), pair_sids in pair_sids_map.items():
                if not f_u or not t_u:
                    continue
                for c_sw in _batched(m_sw, 250):
                    for c_s in _batched(_uniq(pair_sids), 250):
                        ph1 = ",".join("?" * len(c_sw))
                        ph2 = ",".join("?" * len(c_s))
                        con_w.execute(
                            "UPDATE session_model_switch_events SET user_id=? WHERE id IN (%s) AND session_id IN (%s) AND user_id=?" % (ph1, ph2),
                            [f_u] + c_sw + c_s + [t_u],
                        )

        # 兜底清理跨账号/不存在空间孤儿 space_id：本次回滚涉及的会话若 space_id 不属于其 user_id 或空间不存在则置 NULL。
        involved_rb_sids = _uniq(reverted_sids + [p.get("_from_uid_applied") and p["sid"] for p in plan_items
                                                 if p["item_action"] == "revert_move"])
        if involved_rb_sids and "spaces" in _tables(con_w):
            sess_sp_rows = []
            for chunk in _batched(involved_rb_sids, 500):
                ph = ",".join("?" * len(chunk))
                sess_sp_rows.extend(con_w.execute(
                    "SELECT id, user_id, space_id FROM sessions WHERE space_id IS NOT NULL AND id IN (%s)" % ph, chunk
                ).fetchall())
            all_sp_ids = _uniq([r[2] for r in sess_sp_rows])
            sp_owner_map = {}
            for chunk in _batched(all_sp_ids, 500):
                ph = ",".join("?" * len(chunk))
                for spid_r, spu_r in con_w.execute("SELECT id, user_id FROM spaces WHERE id IN (%s)" % ph, chunk).fetchall():
                    sp_owner_map[spid_r] = spu_r
            sid_to_p = {p["src_sid"]: p for p in plan_items if p["item_action"] == "revert_move"}
            nulled_sids = set()
            for sid_r, u_r, sp_r in sess_sp_rows:
                if sp_r in sp_owner_map and sp_owner_map[sp_r] == u_r:
                    continue
                con_w.execute("UPDATE sessions SET space_id=NULL WHERE id=? AND user_id=?", (sid_r, u_r))
                nulled_sids.add(sid_r)
            if nulled_sids:
                warnings.append("已清理 %d 个回滚会话的跨账号/无效空间引用（space_id 已置 NULL 防孤儿引用）" % len(nulled_sids))
                for s_null in nulled_sids:
                    if s_null in sid_to_p:
                        sid_to_p[s_null]["_space_id_applied"] = None

        counters = _recount()
        con_w.execute("COMMIT")
        db_committed = True
    except Exception as e:
        if not db_committed:
            with contextlib.suppress(Exception):
                con_w.execute("ROLLBACK")
            comp_errors.extend(_restore_moved_pairs(moved_to_recycle))
            for fp_new in placed_files:
                if os.path.exists(fp_new) and not _move_to_recycle(fp_new, os.path.join(oid, "failed-rollback")):
                    comp_errors.append({"path": fp_new, "action": "recycle_new_rollback_file",
                                        "error": "回滚中止后新建恢复副本文件移入回收区失败（文件保留在原处）"})
        _cleanup_staging([c["st"] for c in clone_jobs if os.path.exists(c["st"].get("stage_jsonl", ""))])
        for ce in comp_errors:
            warnings.append("回滚补偿未完成：%s（%s）：%s" % (ce.get("action"), ce.get("path"), ce.get("error")))
        comp_txt = ("；注意：%d 个文件补偿未自动完成（原文件未丢，详见 warnings）" % len(comp_errors)) if comp_errors else ""
        if _is_tool_error(e):
            try:
                e.compensation_errors = comp_errors
            except Exception:
                pass
            raise
        cls_err = _tool_error_class() or _FallbackToolError
        err_rb = cls_err("DB_ERROR", "回滚数据库失败，已整体回滚数据库与已移动文件：%s%s" % (e, comp_txt))
        try:
            err_rb.compensation_errors = comp_errors
        except Exception:
            pass
        raise err_rb
    finally:
        con_w.close()

    # DB 提交后：更新 lineage.db（增量 UPDATE，保留 recycled_at 语义）。
    hard_skipped = sum(1 for p in plan_items if p["item_action"] in ("skip_moved_on", "skip_changed"))
    kept_changed = sum(1 for p in plan_items if p["item_action"] == "keep_changed")
    full_done = hard_skipped == 0 and not space_unapplied
    now_i = now_iso()
    uid_map, _ = _accounts_info()
    con_l = _open_lineage(True)
    try:
        con_l.execute("BEGIN IMMEDIATE")
        for p in plan_items:
            ia = p["item_action"]
            it = p["_it"]
            iid = it.get("item_id")
            where = "item_id=?" if iid else "src_sid=? AND COALESCE(op_id, id)=?"
            warg = [iid] if iid else [it.get("src_sid"), oid]
            new_status = "rolled_back" if ia in ("revert_move", "recycle_clone", "clone_to_source", "restore_fast_forward", "restore_overwrite") else it.get("status", "committed")
            if new_status == "committed" and ia in ("noop",):
                new_status = "rolled_back"
            con_l.execute("UPDATE op_item SET status=? WHERE %s" % where, [new_status] + warg)
            if ia == "revert_move":
                con_l.execute("UPDATE instance SET last_uid=?, space_id=?, updated_at_iso=? WHERE sid=?",
                              (p.get("_from_uid_applied"), p.get("_space_id_applied"), now_i, it.get("src_sid")))
            elif ia == "clone_to_source":
                cj = p.get("_clone")
                if cj and cj.get("new_row"):
                    new_sid = cj["new_sid"]
                    _register_alias(con_l, new_sid, cj["lid"])
                    _upsert_instance_row(con_l, new_sid, cj["lid"], cj["new_row"], is_clone=1,
                                         cloned_from_sid=it.get("src_sid"), origin_kind="rollback_restore",
                                         exclude_usage=1, content_hash=cj.get("post_hash"), recycled_at=None)
            elif ia == "recycle_clone":
                con_l.execute("UPDATE instance SET recycled_at=?, updated_at_iso=? WHERE sid=?",
                              (now_i, now_i, it.get("dst_sid") or p["sid"]))
            elif ia in ("restore_fast_forward", "restore_overwrite"):
                rec_h = _compute_for_sids(it.get("dst_sid") or p["sid"], extra_sids=(it.get("src_sid"),),
                                          con_l=con_l, jsonl_path=p.get("_restored_target"))[0]
                con_l.execute("UPDATE instance SET content_hash=?, fp_mask_hash=NULL, updated_at_iso=? WHERE sid=?",
                              (rec_h, now_i, it.get("dst_sid") or p["sid"]))

            if ia in ("revert_move", "recycle_clone", "clone_to_source", "restore_fast_forward", "restore_overwrite"):
                lid = _logical_for_sid(con_l, it.get("dst_sid") or it.get("src_sid"))
                f_u = it.get("to_uid") or batch.get("to_uid")
                t_u = p.get("_from_uid_applied") or it.get("from_uid") or batch.get("from_uid")
                _insert_event(
                    con_l, event_key="rollback:%s:%s:%s" % (oid, it.get("src_sid"), it.get("dst_sid")), logical_id=lid,
                    type_="rollback", from_uid=f_u, from_label=_label_for_uid(f_u, uid_map),
                    to_uid=t_u, to_label=_label_for_uid(t_u, uid_map),
                    sid=it.get("dst_sid") if ia in ("recycle_clone", "restore_fast_forward") else (it.get("src_sid")),
                    src_sid=it.get("src_sid"), dst_sid=it.get("dst_sid") or (p.get("_clone") or {}).get("new_sid"),
                    confidence="observed", ref=os.path.basename(mpath or ""), op_id=oid,
                    description="回滚批次 %s：%s" % (oid, p["item_action_label"]),
                )
        if full_done:
            con_l.execute("UPDATE op_batch SET status='rolled_back', rolled_back_at=?, status_label=? WHERE COALESCE(op_id, id)=?",
                          (now_i, "已回滚" if not kept_changed else "已回滚（%d 项复制后已变更已保留）" % kept_changed, oid))
        else:
            partial_lbl = ("部分回滚（%d 项未还原或已再次迁移，保留当前归属）" % hard_skipped) if hard_skipped else "部分回滚"
            if space_unapplied:
                partial_lbl = "部分回滚（空间/自动化变更明细缺失，空间未回滚）"
            con_l.execute("UPDATE op_batch SET status='partial', status_label=? WHERE COALESCE(op_id, id)=?",
                          (partial_lbl, oid))
        con_l.execute("COMMIT")
    except Exception as e:
        with contextlib.suppress(Exception):
            con_l.execute("ROLLBACK")
        warnings.append("回滚元数据记录失败（会话数据已回滚）：%s" % e)
    finally:
        con_l.close()

    # 非 DB 文件回滚（仅当确有 revert 时恢复记忆/连接器与 mapping；copy 无 mapping）。
    if full_done or counters["reverted"] or counters["recycled"] or counters["conflict_copied"]:
        _restore_memory_connectors(m_eff, warnings, batch.get("to_uid") or (m_eff.get("to") or {}).get("uid"), mpath=mpath)
        if any(p["item_action"] == "revert_move" for p in plan_items):
            cm_recs = []
            if isinstance(m_eff.get("cloud_mapping"), dict):
                cm_recs.append(m_eff["cloud_mapping"])
            cm_recs.extend(m_eff.get("cloud_mapping_records") or [])
            _restore_cloud_mapping(cm_recs, _uniq(reverted_sids), warnings)

    if full_done:
        rb_at = now_i
        m["rolled_back_at"] = rb_at
    else:
        rb_at = None
        # 未全部还原时不写 rolled_back_at，允许后续再次处理剩余项（noop 项会自然跳过）。
        m["rolled_back_at"] = None
    m["rollback_summary"] = {
        "at": now_i, "reverted": counters["reverted"], "recycled": counters["recycled"],
        "conflict_copied": counters["conflict_copied"], "kept_changed": counters["kept_changed"],
        "skipped": counters["skipped"], "partial": not full_done, "warnings": warnings,
        "compensation_errors": comp_errors, "spaces_rollback_complete": not space_unapplied,
        "items": [{k: v for k, v in p.items() if not k.startswith("_")} for p in plan_items],
    }
    m["warnings"] = warnings
    if mpath:
        try:
            _write_json_atomic(mpath, m)
        except OSError as e:
            warnings.append("回滚清单文件写入失败：%s" % e)
    # 若完整回滚，同步 lineage_meta 的清单状态避免回填重复 rollback 事件。
    if full_done and mpath:
        con_l = _open_lineage(True)
        try:
            con_l.execute(
                "INSERT INTO lineage_meta(key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                ("manifest_import:" + os.path.basename(mpath), rb_at or ""),
            )
            con_l.commit()
        finally:
            con_l.close()

    label = "已回滚" if full_done else "部分回滚（%d 项未强拽或跳过）" % hard_skipped
    if kept_changed:
        label += "（%d 项复制后已变更已保留）" % kept_changed
    if space_unapplied:
        label += "（空间/自动化未回滚）"
    report = "%s：撤回移动 %d、回收副本 %d、另存恢复副本 %d、跳过/保留 %d%s" % (
        label, counters["reverted"], counters["recycled"], counters["conflict_copied"],
        counters["kept_changed"] + counters["skipped"],
        ("；注意：" + "；".join(warnings[-4:])) if warnings else "",
    )
    batch_st = "rolled_back" if full_done else "partial"
    return _rollback_result(True, False, report, counters, plan_items, oid, mpath, warnings, batch_status=batch_st,
                            extra={"compensation_errors": comp_errors, "spaces_rollback_complete": not space_unapplied})


def m_for_sp_non_empty(m_dict):
    return [m_dict.get(k) for k in _SP_AUTO_KEYS if m_dict.get(k)]


def _rollback_report_text(counters, dry=False):
    return "%s：撤回归属 %d、回收副本 %d、另存恢复副本 %d、复制后变更保留 %d、跳过 %d" % (
        "回滚预演（0 写入）" if dry else "回滚完成",
        counters["reverted"], counters["recycled"], counters["conflict_copied"],
        counters["kept_changed"], counters["skipped"] + counters.get("noop", 0),
    )


def _rollback_result(ok, dry_run, report, counters, plan_items, oid, mpath, warnings, batch_status="", extra=None):
    items_clean = []
    for p in plan_items:
        items_clean.append({
            "sid": p.get("sid"), "dst_sid": p.get("dst_sid"), "title": p.get("title"),
            "item_action": p.get("item_action"), "item_action_label": p.get("item_action_label"),
            "reason": p.get("reason"),
        })
    out = {
        "ok": ok, "dry_run": bool(dry_run), "report": report,
        "reverted": counters.get("reverted", 0), "recycled": counters.get("recycled", 0),
        "conflict_copied": counters.get("conflict_copied", 0), "kept_changed": counters.get("kept_changed", 0),
        "skipped": counters.get("skipped", 0), "noop": counters.get("noop", 0),
        "warnings": list(warnings or []), "items": items_clean, "op_id": oid, "manifest": mpath,
        "status": batch_status, "status_label": batch_status,
    }
    if extra:
        out.update(extra)
    return out


def _legacy_preexisting_verified_sids(mpath, ids, from_uid, to_uid):
    """在回填（backfill）之前查询 lineage_event 中已存在的迁移事件，确保只认早已被工具登记的旧清单迁移。"""
    base = os.path.basename(mpath)
    con_l = _open_lineage(True)
    try:
        verified = set()
        for sid in ids:
            ev_key = "manifest:%s:%s:move" % (base, sid)
            row = con_l.execute(
                "SELECT 1 FROM lineage_event WHERE event_key=? AND type='move' AND from_uid=? AND to_uid=? LIMIT 1",
                (ev_key, from_uid, to_uid),
            ).fetchone()
            if row:
                verified.add(sid)
        return verified
    finally:
        con_l.close()


def _rollback_legacy(m, mpath, dry_run):
    mpath = _assert_manifest_path_allowed(mpath)
    from_uid = (m.get("from") or {}).get("uid")
    to_uid = (m.get("to") or {}).get("uid")
    ids = _uniq([str(s) for s in (m.get("session_ids") or []) if s])
    if not from_uid or not to_uid or not ids:
        _raise("BAD_MANIFEST", "旧迁移清单缺少 from/to/session_ids：%s" % mpath)
    if (m.get("mode") or "move") != "move" or (m.get("copied") and not m.get("moved")):
        _raise("BAD_MANIFEST", "该清单为复制（copy）模式，旧格式直接回退会把副本改回源账号；请从批次列表按批次回滚以安全回收副本")
    if m.get("rolled_back_at") and not dry_run:
        _raise("ALREADY_ROLLED_BACK", "该迁移清单已回滚过：%s" % m["rolled_back_at"])

    # 安全核验：仅允许回退在回填前已被 lineage_event 登记过、且归属方向与清单一一致的会话，
    # 防止伪造/篡改 JSON 把目标账号的原生无关会话改到其它账号名下。
    verified_sids = _legacy_preexisting_verified_sids(mpath, ids, from_uid, to_uid)
    unverified = [s for s in ids if s not in verified_sids]
    if unverified:
        _raise("MANIFEST_ITEM_UNVERIFIED",
               "有 %d 个会话不在该旧清单的历史迁移登记记录中（如 %s），为防止误改无关原生会话归属，已拒绝整批回滚；"
               "请通过迁移批次列表（批次 ID）操作。" % (len(unverified), unverified[0][:12]))

    warnings = list(m.get("warnings") or [])
    con_w = _open_workbuddy_rw(15)
    reverted = 0
    plan_items = []
    try:
        con_w.execute("BEGIN IMMEDIATE")
        t_ms = now_ms()
        rows = []
        for chunk in _batched(ids, 500):
            ph = ",".join("?" * len(chunk))
            rows.extend(con_w.execute(
                "SELECT id, title, custom_title FROM sessions WHERE id IN (%s) AND user_id=? AND " % ph + LIVE_SQL,
                chunk + [to_uid],
            ).fetchall())
        if not rows:
            con_w.execute("ROLLBACK")
            _raise("ROLLBACK_NO_MATCH",
                   "这些会话当前已不在目标账号（可能已被后续迁移移走），未回退任何空间/记忆/连接器，也未标记为已回滚")
        if dry_run:
            con_w.execute("ROLLBACK")
            for r in rows:
                plan_items.append({"sid": r[0], "dst_sid": None, "title": r[2] or r[1] or r[0],
                                   "item_action": "revert_move", "item_action_label": ITEM_ACTION_LABELS["revert_move"],
                                   "reason": "将退回原账号"})
            counters = {"reverted": len(rows), "recycled": 0, "conflict_copied": 0, "kept_changed": 0, "skipped": len(ids) - len(rows)}
            return _rollback_result(True, True, _rollback_report_text(counters, dry=True), counters, plan_items,
                                    None, mpath, warnings, batch_status="legacy")
        reverted = 0
        for chunk in _batched(ids, 500):
            ph = ",".join("?" * len(chunk))
            cur = con_w.execute(
                "UPDATE sessions SET user_id=? WHERE id IN (%s) AND user_id=? AND " % ph + LIVE_SQL,
                [from_uid] + chunk + [to_uid],
            )
            reverted += cur.rowcount
        if reverted == 0:
            _raise("ROLLBACK_NO_MATCH", "旧清单没有匹配可回退的会话，未执行任何空间/记忆/连接器回退")
        reverted_sids = []
        for chunk in _batched(ids, 500):
            ph = ",".join("?" * len(chunk))
            reverted_sids.extend(r[0] for r in con_w.execute(
                "SELECT id FROM sessions WHERE id IN (%s) AND user_id=?" % ph, chunk + [from_uid]
            ).fetchall())
        sw_ids = [s for s in (m.get("switch_event_ids") or []) if isinstance(s, str)]
        if sw_ids and "session_model_switch_events" in _tables(con_w) and reverted_sids:
            # 仅回退与本次已核验回退会话相关且当前归属目标账号的模型切换事件（嵌套分片，总参数 < 900）。
            for c_sw in _batched(_uniq(sw_ids), 250):
                phs = ",".join("?" * len(c_sw))
                for c_sid in _batched(reverted_sids, 250):
                    con_w.execute(
                        "UPDATE session_model_switch_events SET user_id=? WHERE id IN (%s) AND user_id=? AND "
                        "(session_id IN (%s) OR session_id IS NULL)" % (phs, ",".join("?" * len(c_sid))),
                        [from_uid] + c_sw + [to_uid] + c_sid,
                    )
        _rollback_spaces_automations(con_w, m, reverted_sids, from_uid, to_uid, warnings, legacy_ids=ids)
        con_w.execute("COMMIT")
        for r in rows:
            plan_items.append({"sid": r[0], "dst_sid": None, "title": r[2] or r[1] or r[0],
                               "item_action": "revert_move", "item_action_label": ITEM_ACTION_LABELS["revert_move"],
                               "reason": "已退回原账号"})
    except Exception as e:
        with contextlib.suppress(Exception):
            con_w.execute("ROLLBACK")
        if _is_tool_error(e):
            raise
        _raise("DB_ERROR", "旧清单回滚数据库失败：%s" % e)
    finally:
        con_w.close()

    _restore_memory_connectors(m, warnings, to_uid, mpath=mpath)
    _restore_cloud_mapping([m.get("cloud_mapping")], reverted_sids, warnings)
    rb_at = now_iso()
    m["rolled_back_at"] = rb_at
    m["rollback_summary"] = {"at": rb_at, "reverted": reverted, "partial": reverted < len(ids)}
    m["warnings"] = warnings
    _write_json_atomic(mpath, m)

    con_l = _open_lineage(True)
    try:
        con_l.execute("BEGIN IMMEDIATE")
        con_l.execute(
            "INSERT INTO lineage_meta(key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            ("manifest_import:" + os.path.basename(mpath), rb_at),
        )
        uid_map, _ = _accounts_info()
        for sid in ids:
            lid = _logical_for_sid(con_l, sid)
            con_l.execute("UPDATE instance SET last_uid=?, updated_at_iso=? WHERE sid=?", (from_uid, rb_at, sid))
            _insert_event(con_l, event_key="legacy-rb:%s:%s" % (os.path.basename(mpath), sid), logical_id=lid,
                          type_="rollback", from_uid=to_uid, from_label=_label_for_uid(to_uid, uid_map),
                          to_uid=from_uid, to_label=_label_for_uid(from_uid, uid_map), sid=sid, src_sid=sid,
                          confidence="observed", ref=os.path.basename(mpath),
                          description="旧迁移清单回滚退回原账号")
        con_l.execute("COMMIT")
    except Exception:
        with contextlib.suppress(Exception):
            con_l.execute("ROLLBACK")
    finally:
        con_l.close()
    counters = {"reverted": reverted, "recycled": 0, "conflict_copied": 0, "kept_changed": 0,
                "skipped": max(0, len(ids) - reverted)}
    return _rollback_result(True, False, "已按加固规则回滚旧清单 %d 个会话%s" % (
        reverted, ("；注意：" + "；".join(warnings[-3:])) if warnings else ""), counters, plan_items, None, mpath,
        warnings, batch_status="rolled_back")


def rollback(ref: dict, dry_run=False):
    kind, batch, items, m, mpath = _resolve_rollback_source(ref)
    if dry_run:
        if kind == "legacy":
            return _rollback_legacy(m, mpath, True)
        return _rollback_v3(batch, items, m, mpath, True)
    with _MigrationLock(timeout_ms=15000):
        # 锁内重读最新状态避免 TOCTOU。
        kind, batch, items, m, mpath = _resolve_rollback_source(ref)
        if kind == "legacy":
            return _rollback_legacy(m, mpath, False)
        return _rollback_v3(batch, items, m, mpath, False)


# ---------------------------------------------------------------------------
# 批次列表、切号关联、同源家族合并
# ---------------------------------------------------------------------------

def _switch_status_for(switch_op_id, kind):
    if not switch_op_id or kind == "legacy_manifest":
        return "not_requested"
    st = _read_json(os.path.join(data_dir(), "switch-state.json"), {}) or {}
    stage_map = lambda stage: "done" if stage == "done" else ("failed" if stage == "failed" else ("pending" if stage else "unknown"))
    if st.get("id") == switch_op_id:
        return stage_map(st.get("stage"))
    for h in st.get("history") or []:
        if isinstance(h, dict) and h.get("id") == switch_op_id:
            return stage_map(h.get("stage"))
    return "unknown"


def _batch_brief_from_db(b, items, uid_map):
    oid = b.get("op_id") or b.get("id")
    m = _read_json(b.get("manifest_path"), {}) if b.get("manifest_path") else {}
    summ = _loads(b.get("summary_json"), {})
    status = b.get("status") or "unknown"
    executed = sum(1 for it in items if it.get("status") == "committed" and it.get("action") not in ("skip", "blocked"))
    skipped = sum(1 for it in items if it.get("status") == "skipped" or it.get("action") == "skip")
    label_map = {"committed": "已提交", "prepared": "准备中", "committing": "提交中",
                 "rolled_back": "已回滚", "failed": "失败/已终止", "partial": "部分完成"}
    st_label = b.get("status_label") or label_map.get(status, status)
    kind = b.get("kind") or ("legacy_manifest" if (b.get("id") or "").startswith("legacy-") else "transfer")
    can_rb = status in ("committed", "partial") and not b.get("rolled_back_at")
    rb_hint = "可回滚（先预演逐条计划）" if can_rb else ("已完整回滚" if status == "rolled_back" else "当前状态不可直接回滚")
    mig_status = "done"
    if status == "partial" or skipped > 0:
        mig_status = "partial"
    elif status not in ("committed", "rolled_back"):
        mig_status = "unknown"
    to_name = b.get("to_name") or (m.get("to") or {}).get("name") or b.get("to_label")
    brief_items = []
    for it in items:
        brief_items.append({
            "src_sid": it.get("src_sid"), "dst_sid": it.get("dst_sid"), "title": it.get("title"),
            "from_uid": it.get("from_uid"), "to_uid": it.get("to_uid"), "action": it.get("action"),
            "status": it.get("status"), "pre_hash_short": (it.get("pre_hash") or "")[:10],
            "post_hash_short": (it.get("post_hash") or "")[:10],
        })
    warnings = _loads(b.get("warnings_json"), []) or (m.get("warnings") or [])
    return {
        "op_id": oid, "kind": kind, "mode": b.get("mode"), "status": status, "status_label": st_label,
        "from_uid": b.get("from_uid"), "from_label": b.get("from_label") or _label_for_uid(b.get("from_uid"), uid_map),
        "to_uid": b.get("to_uid"), "to_label": b.get("to_label") or _label_for_uid(b.get("to_uid"), uid_map),
        "to_name": to_name, "created_at": b.get("created_at"), "committed_at": b.get("committed_at"),
        "rolled_back_at": b.get("rolled_back_at"), "count": len(items), "executed": executed,
        "skipped": skipped, "can_rollback": can_rb, "rollback_hint": rb_hint,
        "manifest_path": b.get("manifest_path"), "db_backup": b.get("db_backup"),
        "switch_op_id": b.get("switch_op_id") or m.get("switch_op_id"),
        "warnings": warnings, "migration_status": mig_status,
        "switch_status": _switch_status_for(b.get("switch_op_id") or m.get("switch_op_id"), kind),
        "items": brief_items, "real_sample": bool(b.get("real_sample") or False),
    }


def list_batches():
    uid_map, _ = _accounts_info()
    con_l = _open_lineage(True)
    out = []
    known_op_ids, known_mpaths = set(), set()
    try:
        cur = con_l.execute("SELECT * FROM op_batch")
        for r in cur.fetchall():
            b = _row_dict(cur, r)
            oid = b.get("op_id") or b.get("id")
            known_op_ids.add(oid)
            if b.get("manifest_path"):
                known_mpaths.add(os.path.abspath(b["manifest_path"]))
            items = _op_items_for_batch(con_l, b)
            if not items and b.get("manifest_path"):
                m = _read_json(b["manifest_path"], {}) or {}
                items = list(m.get("items") or [])
            out.append(_batch_brief_from_db(b, items, uid_map))
    finally:
        con_l.close()

    for f in sorted(glob.glob(os.path.join(backups_dir(), "migrate-*.json")), reverse=True):
        m = _read_json(f, None)
        if not isinstance(m, dict):
            continue
        if os.path.abspath(f) in known_mpaths or (m.get("op_id") and m.get("op_id") in known_op_ids):
            continue
        ids = list(m.get("session_ids") or [])
        rb_at = m.get("rolled_back_at")
        preview = m.get("sessions") or []
        p_titles = {p.get("id"): p.get("title") for p in preview if isinstance(p, dict)}
        items = [{"src_sid": s, "dst_sid": s, "title": p_titles.get(s) or s,
                  "from_uid": (m.get("from") or {}).get("uid"), "to_uid": (m.get("to") or {}).get("uid"),
                  "action": m.get("mode") or "move", "status": "committed", "pre_hash_short": "", "post_hash_short": ""}
                 for s in ids]
        sw_op = m.get("switch_op_id")
        out.append({
            "op_id": m.get("op_id") or os.path.basename(f), "kind": "legacy_manifest",
            "mode": m.get("mode") or "move", "status": "rolled_back" if rb_at else "committed",
            "status_label": "已回滚（历史清单）" if rb_at else "历史迁移清单",
            "from_uid": (m.get("from") or {}).get("uid"),
            "from_label": (m.get("from") or {}).get("name") or _label_for_uid((m.get("from") or {}).get("uid"), uid_map),
            "to_uid": (m.get("to") or {}).get("uid"),
            "to_label": (m.get("to") or {}).get("name") or _label_for_uid((m.get("to") or {}).get("uid"), uid_map),
            "to_name": (m.get("to") or {}).get("name"), "created_at": m.get("created_at"),
            "committed_at": m.get("created_at"), "rolled_back_at": rb_at, "count": len(ids),
            "executed": m.get("moved") or len(ids), "skipped": 0, "can_rollback": not rb_at,
            "rollback_hint": "旧版清单（加固回滚：校验归属、0 匹配拒绝回退）" if not rb_at else "已回滚",
            "manifest_path": f, "db_backup": m.get("db_backup"), "switch_op_id": sw_op,
            "warnings": m.get("warnings") or [], "migration_status": "done" if rb_at else "unknown",
            "switch_status": _switch_status_for(sw_op, "legacy_manifest"), "items": items, "real_sample": True,
        })
    out.sort(key=lambda x: x.get("created_at") or "", reverse=True)
    summary = {
        "total": len(out),
        "rollbackable": sum(1 for b in out if b["can_rollback"]),
        "partial_switch": sum(1 for b in out if b["switch_status"] in ("failed", "pending")),
        "rolled_back": sum(1 for b in out if b["status"] == "rolled_back" or b.get("rolled_back_at")),
    }
    return {"ok": True, "batches": out, "summary": summary}


def attach_switch(batch_op_id=None, manifest_path=None, switch_op_id=None, to_name=None):
    con_l = _open_lineage(True)
    try:
        con_l.execute("BEGIN IMMEDIATE")
        where, args = None, []
        if batch_op_id:
            where, args = "COALESCE(op_id, id)=?", [batch_op_id]
        elif manifest_path:
            where, args = "manifest_path=?", [manifest_path]
        else:
            con_l.execute("ROLLBACK")
            return {"ok": False, "error": {"code": "BAD_ARG", "message": "需要 batch_op_id 或 manifest_path"}}
        sets, vals = [], []
        if switch_op_id is not None:
            sets.append("switch_op_id=?")
            vals.append(switch_op_id)
        if to_name is not None:
            sets.append("to_name=?")
            vals.append(to_name)
        if sets:
            con_l.execute("UPDATE op_batch SET %s WHERE %s" % (",".join(sets), where), vals + args)
        row = con_l.execute("SELECT manifest_path, switch_op_id, to_name FROM op_batch WHERE %s" % where, args).fetchone()
        con_l.execute("COMMIT")
        if row and row[0] and os.path.isfile(row[0]):
            m = _read_json(row[0], None)
            if isinstance(m, dict):
                if switch_op_id is not None:
                    m["switch_op_id"] = switch_op_id
                if to_name is not None:
                    m["to_name"] = to_name
                    m.setdefault("to", {})["name"] = to_name
                _write_json_atomic(row[0], m)
        return {"ok": True, "report": "已关联切号状态到迁移批次"}
    except Exception:
        with contextlib.suppress(Exception):
            con_l.execute("ROLLBACK")
        raise
    finally:
        con_l.close()


def link_inferred_family(sids) -> dict:
    sids = _uniq([str(s) for s in (sids or []) if s])
    if len(sids) < 2:
        _raise("INVALID_ARG", "至少需要 2 个会话才能合并同源家族")
    with _MigrationLock(timeout_ms=15000):
        con_l = _open_lineage(True)
        try:
            con_l.execute("BEGIN IMMEDIATE")
            lids = []
            conf_by_lid = {}
            for sid in sids:
                lid = _ensure_logical_for_sid(con_l, sid)
                if lid not in lids:
                    lids.append(lid)
                if lid not in conf_by_lid:
                    r_cf = con_l.execute("SELECT origin_confidence FROM logical_session WHERE logical_id=?", (lid,)).fetchone()
                    conf_by_lid[lid] = (r_cf[0] if r_cf and r_cf[0] else "unknown")
            root = lids[0]
            for other in lids[1:]:
                con_l.execute("UPDATE family_alias SET logical_id=?, updated_at=? WHERE logical_id=?",
                              (root, now_iso(), other))
                con_l.execute("UPDATE instance SET logical_id=? WHERE logical_id=?", (root, other))
                con_l.execute("UPDATE lineage_event SET logical_id=? WHERE logical_id=?", (root, other))
                con_l.execute("DELETE FROM logical_session WHERE logical_id=?", (other,))
            for sid in sids:
                _register_alias(con_l, sid, root)
            # 合并后遮蔽 sid 集已改变：清空新家族全部 instance 的旧指纹缓存，触发按新遮蔽集重算。
            con_l.execute(
                "UPDATE instance SET content_hash=NULL, fp_mask_hash=NULL WHERE logical_id=?", (root,)
            )
            conf_rank = {"observed": 4, "manifest": 3, "inferred": 2, "unknown": 1}
            best_conf = max((conf_by_lid.get(l) or "unknown" for l in lids), key=lambda c: conf_rank.get(c, 1))
            con_l.execute(
                "UPDATE logical_session SET origin_confidence=?, origin_label=?, updated_at=? WHERE logical_id=?",
                (best_conf, "指纹推测同源，经用户确认合并家族", now_iso(), root),
            )
            _insert_event(con_l, event_key="link:%s:%s" % (root, uuid.uuid4().hex[:10]), logical_id=root,
                          type_="link", sid=sids[0], confidence="inferred",
                          description="合并 %d 个逻辑会话家族为同一同源家族（推测确认）" % len(lids))
            con_l.execute("COMMIT")
        except Exception:
            with contextlib.suppress(Exception):
                con_l.execute("ROLLBACK")
            raise
        finally:
            con_l.close()
    return {"ok": True, "logical_id": root, "linked": len(lids), "report": "已合并为同源家族 %s" % root}


# ---------------------------------------------------------------------------
# 分组 API（groups_list / groups_save / groups_delete / plan_groups / run_groups）
# ---------------------------------------------------------------------------

def _group_row_to_dict(g):
    raw_at = _loads(g.get("allowed_target_uids_json"), [])
    at_uids = _uniq([str(x) for x in raw_at if isinstance(x, str)]) if isinstance(raw_at, list) else []
    return {
        "group_id": g.get("group_id"), "name": g.get("name"), "color": g.get("color") or "",
        "mode": g.get("mode") or "copy", "target_policy": g.get("target_policy") or "to_target",
        "fixed_target_uid": g.get("fixed_target_uid") or "",
        "trigger_manual": bool(g.get("trigger_manual")), "trigger_relay": bool(g.get("trigger_relay")),
        "conflict_policy": g.get("conflict_policy") or "pause", "cloud_policy": g.get("cloud_policy") or "skip",
        "extras": _loads(g.get("extras_json"), DEFAULT_EXTRAS),
        "enabled": bool(g.get("enabled")), "rule_rev": g.get("rule_rev") or 1,
        "member_sids": _loads(g.get("member_sids_json"), []),
        "excluded_sids": _loads(g.get("excluded_sids_json"), []),
        "filter": _loads(g.get("filter_json"), {}),
        "allowed_target_uids": at_uids,
        "updated_at": g.get("updated_at"), "created_at": g.get("created_at"),
    }


def _load_local_dataset(con_l, con_w):
    cur = con_w.execute(
        "SELECT * FROM sessions WHERE (transport='local' OR transport IS NULL) AND " + LIVE_SQL
        + " ORDER BY updated_at DESC"
    )
    rows_local = [_row_dict(cur, r) for r in cur.fetchall()]
    space_map = _space_map(con_w)
    lid_by_sid, by_lid = {}, collections.defaultdict(list)
    for r in rows_local:
        sid = r["id"]
        lid = _logical_for_sid(con_l, sid) or sid
        lid_by_sid[sid] = lid
        by_lid[lid].append(r)
    prev_map = {r[0]: r[1] for r in con_l.execute("SELECT sid, first_preview FROM instance").fetchall()}
    return rows_local, space_map, lid_by_sid, by_lid, prev_map


def _resolve_group_entries(con_l, group_d, dataset, uid_map, active_uid):
    rows_local, space_map, lid_by_sid, by_lid, prev_map = dataset
    member_sids = group_d.get("member_sids") or []
    excluded_sids = group_d.get("excluded_sids") or []
    flt = group_d.get("filter") or {}

    ex_lids = set()
    for ex in excluded_sids:
        ex_lids.add(lid_by_sid.get(ex) or _logical_for_sid(con_l, ex) or ex)

    cand_sids = set()
    local_sids = set(lid_by_sid.keys())
    for msid in member_sids:
        if msid not in local_sids:
            continue  # 钉选会话已软删/不存在则忽略
        lid = lid_by_sid.get(msid) or msid
        # C1：钉选家族当前所在副本（该 logical 下全部当前 local 存活副本）都纳入候选。
        for r in by_lid.get(lid) or []:
            cand_sids.add(r["id"])

    kw = (flt.get("keyword") or "").strip().casefold() if flt.get("keyword") else ""
    sp_f = (flt.get("space") or "").strip().casefold() if flt.get("space") else ""
    if kw or sp_f:
        for r in rows_local:
            sid = r["id"]
            sname = ((space_map.get(r.get("space_id")) or {}).get("name") or "").casefold()
            title_s = ((r.get("custom_title") or r.get("title") or "")).casefold()
            pv = (prev_map.get(sid) or "").casefold()
            ok_sp = (sp_f in sname) if sp_f else True
            ok_kw = (kw in title_s or kw in sname or kw in pv) if kw else True
            if ok_sp and ok_kw:
                cand_sids.add(sid)

    cand_sids = {s for s in cand_sids if s not in set(excluded_sids) and lid_by_sid.get(s, s) not in ex_lids}
    entries_by_lid = collections.defaultdict(list)
    for sid in cand_sids:
        entries_by_lid[lid_by_sid.get(sid, sid)].append(sid)

    entries = []
    for lid, sids_c in entries_by_lid.items():
        fam_rows = by_lid.get(lid) or []
        row_map = {r["id"]: r for r in fam_rows}
        reps_in = [row_map[s] for s in sids_c if s in row_map]

        def _prio(r):
            return (0 if (active_uid and r.get("user_id") == active_uid) else 1, -(r.get("updated_at") or 0))

        reps_in.sort(key=_prio)
        rep = reps_in[0]
        all_fam_sids = sorted({r["id"] for r in fam_rows} | set(sids_c))
        entries.append({
            "sid": rep["id"], "member_sids": all_fam_sids, "family_sids": all_fam_sids,
            "title": _display_title(rep), "uid": rep.get("user_id"),
            "account_label": _label_for_uid(rep.get("user_id"), uid_map), "logical_id": lid,
            "space": (space_map.get(rep.get("space_id")) or {}).get("name") or "",
            "transport": rep.get("transport") or "local",
            "replicas": [{"sid": r["id"], "uid": r.get("user_id"), "title": _display_title(r)} for r in reps_in],
        })
    entries.sort(key=lambda e: e["title"])
    return entries


def groups_list():
    _open_lineage(True).close()
    con_l = _open_lineage(True)
    con_w = _open_workbuddy_ro()
    try:
        dataset = _load_local_dataset(con_l, con_w)
    finally:
        con_w.close()
    try:
        uid_map, active_uid = _accounts_info()
        cur = con_l.execute("SELECT * FROM tool_group ORDER BY created_at ASC, name ASC")
        raw_groups = [_row_dict(cur, r) for r in cur.fetchall()]
        groups_out = []
        covered_sids = set()
        lid_group_names = collections.defaultdict(list)
        group_entries_map = {}
        for g in raw_groups:
            gd = _group_row_to_dict(g)
            entries = _resolve_group_entries(con_l, gd, dataset, uid_map, active_uid)
            group_entries_map[gd["group_id"]] = entries
            for e in entries:
                for s in e.get("family_sids") or e["member_sids"]:
                    covered_sids.add(s)
            gd["resolved_members"] = [
                {k: v for k, v in e.items() if k not in ("family_sids",)} for e in entries
            ]
            gd["resolved_count"] = len(entries)
            fam_local_lids = {e["logical_id"] for e in entries}
            gd["local_resolved_count"] = len(fam_local_lids)
            gd["overlap_names"] = []
            groups_out.append(gd)
        # overlap_names：同一家族出现在多个分组时列出其它组名。
        for idx, gd in enumerate(groups_out):
            own_lids = {e["logical_id"] for e in group_entries_map[gd["group_id"]]}
            overlaps = []
            for other in groups_out:
                if other["group_id"] == gd["group_id"]:
                    continue
                o_lids = {e["logical_id"] for e in group_entries_map[other["group_id"]]}
                if own_lids & o_lids and other["name"] not in overlaps:
                    overlaps.append(other["name"])
            gd["overlap_names"] = overlaps
        ungrouped = sum(1 for r in dataset[0] if r["id"] not in covered_sids)
        return {"ok": True, "groups": groups_out, "ungrouped_local_count": ungrouped}
    finally:
        con_l.close()


def _is_bound_uid(uid):
    uid_map, _ = _accounts_info()
    if uid in uid_map and uid_map[uid].get("bound"):
        return True
    # 兜底直接读注册表文件。
    reg = _read_json(os.path.join(data_dir(), "accounts.json"), {}) or {}
    return any(str(a.get("uid")) == str(uid) for a in (reg.get("accounts") or []) if isinstance(a, dict))


def groups_save(group: dict):
    group = dict(group or {})
    con_l = _open_lineage(True)
    try:
        existing = None
        gid = group.get("group_id")
        if gid:
            cur = con_l.execute("SELECT * FROM tool_group WHERE group_id=?", (gid,))
            er = cur.fetchone()
            if er:
                existing = _group_row_to_dict(_row_dict(cur, er))
        base = existing or {}
        name = group.get("name", base.get("name"))
        if not isinstance(name, str) or not (1 <= len(name.strip()) <= 40):
            _raise("INVALID_GROUP", "分组名称需为 1–40 个字符")
        name = name.strip()
        mode = group.get("mode", base.get("mode") or "copy")
        if mode not in ("copy", "move"):
            _raise("INVALID_GROUP", "分组 mode 只能是 copy 或 move")
        target_policy = group.get("target_policy", base.get("target_policy") or "to_target")
        if target_policy not in ("to_target", "fixed", "next_pool"):
            _raise("INVALID_GROUP", "不支持的 target_policy")
        fixed_uid = group.get("fixed_target_uid", base.get("fixed_target_uid") or "") or ""
        if target_policy == "fixed":
            if not fixed_uid or not _is_bound_uid(fixed_uid):
                _raise("INVALID_GROUP", "固定目标账号必须是已绑定账号 uid")
        cp = group.get("conflict_policy", base.get("conflict_policy") or "pause")
        if cp not in ("pause", "skip_identical", "keep_both", "overwrite_clone"):
            _raise("INVALID_GROUP", "不支持的冲突策略 conflict_policy")
        cloud_policy = group.get("cloud_policy", base.get("cloud_policy") or "skip")
        if cloud_policy not in ("skip", "summary_export"):
            cloud_policy = "skip"
        extras = dict(DEFAULT_EXTRAS)
        for k, v in (base.get("extras") or {}).items():
            if k in extras:
                extras[k] = bool(v)
        for k, v in (group.get("extras") or {}).items():
            if k in extras:
                extras[k] = bool(v)
        trigger_manual = group.get("trigger_manual", base.get("trigger_manual", True))
        trigger_relay = group.get("trigger_relay", base.get("trigger_relay", False))
        enabled = group.get("enabled", base.get("enabled", True))
        member_sids = list(group.get("member_sids", base.get("member_sids") or []))
        excluded_sids = list(group.get("excluded_sids", base.get("excluded_sids") or []))
        flt_in = group.get("filter", base.get("filter") or {})
        flt = {"space": (flt_in or {}).get("space") or "", "keyword": (flt_in or {}).get("keyword") or ""}
        color = group.get("color", base.get("color") or "")
        at = group.get("allowed_target_uids")
        if at is None:
            at = base.get("allowed_target_uids") or []
        if not isinstance(at, list):
            _raise("INVALID_GROUP", "圈内目标限制 allowed_target_uids 必须是数组")
        at_uids = _uniq([str(x) for x in at if x])
        rule_rev = (base.get("rule_rev") or 0) + 1 if existing else 1
        now_i = now_iso()
        if not gid:
            gid = "grp-" + uuid.uuid4().hex[:12]
        created_at = base.get("created_at") or now_i
        con_l.execute("BEGIN IMMEDIATE")
        con_l.execute(
            "INSERT OR REPLACE INTO tool_group"
            "(group_id, name, color, mode, target_policy, fixed_target_uid, trigger_manual, trigger_relay,"
            " conflict_policy, cloud_policy, extras_json, enabled, rule_rev, member_sids_json,"
            " excluded_sids_json, filter_json, allowed_target_uids_json, created_at, updated_at)"
            " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (gid, name, color, mode, target_policy, fixed_uid, 1 if trigger_manual else 0,
             1 if trigger_relay else 0, cp, cloud_policy, _j(extras), 1 if enabled else 0, rule_rev,
             _j(_uniq(member_sids)), _j(_uniq(excluded_sids)), _j(flt), _j(at_uids), created_at, now_i),
        )
        con_l.execute("COMMIT")
    except Exception:
        with contextlib.suppress(Exception):
            con_l.execute("ROLLBACK")
        raise
    finally:
        con_l.close()
    one = [g for g in groups_list()["groups"] if g["group_id"] == gid]
    return {"ok": True, "group": one[0] if one else None, "report": "已保存分组「%s」" % name}


def groups_delete(group_id):
    if not group_id:
        _raise("INVALID_ARG", "缺少 group_id")
    con_l = _open_lineage(True)
    try:
        con_l.execute("BEGIN IMMEDIATE")
        con_l.execute("DELETE FROM tool_group WHERE group_id=?", (str(group_id),))
        con_l.execute("COMMIT")
    except Exception:
        with contextlib.suppress(Exception):
            con_l.execute("ROLLBACK")
        raise
    finally:
        con_l.close()
    return {"ok": True, "report": "已删除分组（未改动任何会话归属）"}


_POLICY_RANK = {"keep_both": 1, "overwrite_clone": 2, "skip_identical": 3, "pause": 4}


def _policy_for_key(val):
    if isinstance(val, dict):
        val = val.get("decision") or val.get("action")
    return val if val in ("keep_both", "skip", "overwrite_clone") else None


def plan_groups(trigger="manual", target_uid="", from_uid=None, target_name=None,
                group_ids=None, item_overrides=None):
    trigger = trigger or "manual"
    item_overrides = item_overrides or {}
    uid_map, _ = _accounts_info()
    resolved_t_uid = target_uid or ""
    if not resolved_t_uid and target_name:
        resolved_t_uid = _resolve_target_info({"to": target_name})[0] or ""

    con_l = _open_lineage(True)
    con_w = _open_workbuddy_ro()
    try:
        dataset = _load_local_dataset(con_l, con_w)
        cur = con_l.execute("SELECT * FROM tool_group")
        raw_groups = [_row_dict(cur, r) for r in cur.fetchall()]
        # 云副本查询供 cloud_skipped 明细展示。
        cur_c = con_w.execute("SELECT * FROM sessions WHERE transport='cloud' AND " + LIVE_SQL)
        cloud_rows = [_row_dict(cur_c, r) for r in cur_c.fetchall()]
    finally:
        con_w.close()
    try:
        matched_meta = []
        other_meta = []
        active_groups = []
        gset = set(group_ids or [])
        for g in raw_groups:
            gd = _group_row_to_dict(g)
            if not gd["enabled"]:
                continue
            at_uids = gd.get("allowed_target_uids") or []
            if at_uids and (not resolved_t_uid or resolved_t_uid not in at_uids):
                continue
            if gset:
                if gd["group_id"] not in gset:
                    continue
            else:
                if trigger == "manual" and not gd["trigger_manual"]:
                    continue
                if trigger == "relay" and not gd["trigger_relay"]:
                    continue
            tp = gd["target_policy"]
            if tp == "fixed":
                ft = gd["fixed_target_uid"]
                if resolved_t_uid and ft != resolved_t_uid:
                    other_meta.append({
                        "group_id": gd["group_id"], "name": gd["name"], "fixed_target_uid": ft,
                        "fixed_target_label": _label_for_uid(ft, uid_map),
                    })
                    continue
                g_target = ft
            elif tp == "next_pool":
                g_target = resolved_t_uid
                if not g_target:
                    continue
            else:
                g_target = resolved_t_uid
            if not g_target:
                continue
            entries = _resolve_group_entries(con_l, gd, dataset, uid_map, _current_uid_safe())
            matched_meta.append({"group_id": gd["group_id"], "name": gd["name"], "mode": gd["mode"]})
            active_groups.append((gd, g_target, entries))

        rows_local, space_map, lid_by_sid, by_lid, prev_map = dataset
        t_name = _label_for_uid(resolved_t_uid, uid_map)
        # 云端 sid 按 logical 索引。
        cloud_by_lid = collections.defaultdict(list)
        for cr in cloud_rows:
            cl = _logical_for_sid(con_l, cr["id"]) or cr["id"]
            cloud_by_lid[cl].append(cr)

        inst_clone = {r[0]: int(r[1] or 0) for r in con_l.execute("SELECT sid, is_clone FROM instance").fetchall()}

        # 聚合 key = (logical_id, target_uid)
        agg = collections.OrderedDict()
        cloud_items = collections.OrderedDict()
        for gd, g_target, entries in active_groups:
            g_extras = dict(gd["extras"] or {})
            for e in entries:
                lid = e["logical_id"]
                # 家族当前全部本地存活副本（跨源合并选择真实源行）。
                fam_local = by_lid.get(lid) or []
                if not fam_local:
                    for cr in cloud_by_lid.get(lid) or []:
                        ck = (lid, g_target)
                        if ck not in cloud_items:
                            cloud_items[ck] = {
                                "src_sid": cr["id"], "title": _display_title(cr), "actual_from_uid": cr.get("user_id"),
                                "actual_from_label": _label_for_uid(cr.get("user_id"), uid_map), "from_uid": cr.get("user_id"),
                                "to_uid": g_target, "to_label": _label_for_uid(g_target, uid_map), "logical_id": lid,
                                "group_names": [], "item_mode": "skip", "status": "cloud_skipped",
                                "status_label": "云端会话跳过", "planned_action": "skip", "decision": "skip",
                                "conflict_kind": "", "hash_short": "", "messages": 0,
                                "reason": "云端会话按 cloud_policy=%s 跳过（summary_export 为 P2 后续项）" % gd["cloud_policy"],
                                "executable": False, "blocked": False, "extras": {},
                            }
                        if gd["name"] not in cloud_items[ck]["group_names"]:
                            cloud_items[ck]["group_names"].append(gd["name"])
                    continue
                key = (lid, g_target)
                if key not in agg:
                    agg[key] = {
                        "logical_id": lid, "target_uid": g_target, "family_local": fam_local,
                        "group_names": [], "modes": [], "policies": [], "extras": dict(DEFAULT_EXTRAS),
                        "has_overwrite_clone_group": False,
                    }
                a = agg[key]
                if gd["name"] not in a["group_names"]:
                    a["group_names"].append(gd["name"])
                if gd["mode"] not in a["modes"]:
                    a["modes"].append(gd["mode"])
                if gd["conflict_policy"] not in a["policies"]:
                    a["policies"].append(gd["conflict_policy"])
                for ek in DEFAULT_EXTRAS:
                    a["extras"][ek] = bool(a["extras"][ek] or g_extras.get(ek))

        # 一次性批量计算涉及家族指纹（同家族统一遮蔽集，instance 缓存命中直接复用）。
        fp_by_lid = {}
        fam_batch = []
        fam_batch_meta = []  # [(lid, row_id), ...] 与 fam_batch 结果平行
        for (lid, _tu) in list(agg.keys()):
            if lid in fp_by_lid:
                continue
            fam_local = by_lid.get(lid) or []
            mask = _family_sids(con_l, lid) | {r["id"] for r in fam_local}
            fp_by_lid[lid] = {}
            for r in fam_local:
                fpath = _find_jsonl(r["id"], r.get("cwd"))
                fam_batch.append((r["id"], fpath, mask))
                fam_batch_meta.append((lid, r["id"]))
        if fam_batch:
            for (lid, rid), (ch, sq, inf) in zip(fam_batch_meta, _fingerprint_many_cached(con_l, fam_batch)):
                fp_by_lid[lid][rid] = (ch, sq, (inf or {}).get("messages") or 0)

        items_out = []
        pause_blocked = 0
        for key, a in agg.items():
            lid, g_target = key
            fam_local = a["family_local"]
            fdict = fp_by_lid.get(lid) or {}
            target_rows = [r for r in fam_local if r.get("user_id") == g_target]
            target_hashes = {fdict[r["id"]][0] for r in target_rows if fdict.get(r["id"]) and fdict[r["id"]][0]}
            item_mode = "copy" if "copy" in a["modes"] else ("move" if a["modes"] else "copy")
            # item_extras 的 automations 默认 False，仅组显式 True 才 True（上面已并集，确认保持 False 默认）。
            src_pool = [r for r in fam_local if r.get("user_id") != g_target]

            def _src_prio(r):
                rh = fdict.get(r["id"], (None, None, 0))[0]
                diff_t = bool(rh) and (rh not in target_hashes or not target_hashes)
                u_match = 0 if (from_uid and r.get("user_id") == from_uid) else 1
                # 若 from_uid 下那条与目标相同而其它源副本不同，优先不同副本。
                return (0 if diff_t else 1, u_match, -(r.get("updated_at") or 0))

            ordered_src = sorted(src_pool, key=_src_prio)
            src_row = ordered_src[0] if ordered_src else (fam_local[0] if fam_local else None)
            if not src_row:
                continue
            src_sid = src_row["id"]
            src_uid = src_row.get("user_id")
            src_hash = fdict.get(src_sid, (None, None, 0))[0]
            msg_n = fdict.get(src_sid, (None, None, 0))[2]
            cross_source = bool(from_uid and src_uid != from_uid)

            decision = None
            status, status_label = "ready", "干净落地"
            planned_action = item_mode
            executable, blocked = True, False
            conflict_kind, reason = "", ""
            extras_out = dict(a["extras"])
            extras_out["automations"] = bool(a["extras"].get("automations", False))

            if target_rows and src_hash and src_hash in target_hashes:
                status, status_label = "skip_identical", "目标已有相同副本"
                planned_action, decision, executable = "skip", "skip", False
                reason = "目标账号已有规范化哈希一致的同族副本，幂等跳过"
            elif target_rows:
                status, status_label = "conflict", "目标有同族不同版本副本"
                conflict_kind = "diverged"
                policies = a["policies"] or ["pause"]
                top_policy = max(policies, key=lambda p: _POLICY_RANK.get(p, 4))
                clone_targets = [r for r in target_rows if inst_clone.get(r["id"], 0) == 1]
                ov = _policy_for_key(item_overrides.get(src_sid))
                if ov:
                    decision = ov
                elif top_policy in ("pause", "skip_identical"):
                    decision = "ask"
                elif top_policy == "overwrite_clone":
                    decision = "overwrite_clone" if (clone_targets and item_mode == "copy") else "keep_both"
                else:
                    decision = "keep_both"

                allowed_overwrite = bool(clone_targets and item_mode == "copy")
                if decision == "overwrite_clone" and not allowed_overwrite:
                    decision = "keep_both"
                    reason = "目标冲突副本非本工具克隆副本，已自动降级 keep_both（绝不覆盖原生会话）"

                if decision == "ask":
                    planned_action, executable, blocked = "blocked", False, True
                    pause_blocked += 1
                    status_label = "冲突待确认（暂停）"
                    reason = "组冲突策略为 %s：需先选择并存保留或本次跳过；正式切号会在关客户端前安全拦截" % top_policy
                elif decision == "skip":
                    planned_action, executable, blocked = "skip", False, False
                    if ov:
                        status_label = "本次跳过（已确认）"
                    reason = "冲突项按本次覆盖决定跳过"
                elif decision == "overwrite_clone":
                    planned_action, executable, blocked = "copy", True, False
                    item_mode_out = "copy"
                    status_label = "覆盖克隆副本（已确认）"
                    reason = "仅覆盖目标工具克隆副本（先备份再覆盖）"
                    # 保持下方 item_mode 变量为 copy 供执行
                    a["_force_item_mode"] = "copy"
                else:
                    planned_action, executable, blocked = item_mode, True, False
                    if ov == "keep_both":
                        status_label = ("并存复制（已确认）" if item_mode == "copy" else "并存移动（已确认）")
                    if not reason:
                        reason = "分叉副本并存保留，不覆盖目标现有版本"
            else:
                if cross_source:
                    status_label = "跨源并入目标"
                    reason = "源副本当前在账号 %s（跨源分组自动并入）" % _label_for_uid(src_uid, uid_map)
                else:
                    reason = "目标账号无同族本地副本，可直接%s" % ("复制" if item_mode == "copy" else "移动")

            items_out.append({
                "src_sid": src_sid, "title": _display_title(src_row), "actual_from_uid": src_uid,
                "actual_from_label": _label_for_uid(src_uid, uid_map), "from_uid": src_uid,
                "to_uid": g_target, "to_label": _label_for_uid(g_target, uid_map), "logical_id": lid,
                "group_names": a["group_names"], "item_mode": a.get("_force_item_mode") or item_mode,
                "status": status, "status_label": status_label, "planned_action": planned_action,
                "decision": decision, "conflict_kind": conflict_kind,
                "hash_short": (src_hash or "")[:10], "messages": msg_n, "reason": reason,
                "executable": executable, "blocked": blocked, "extras": extras_out,
                "cross_source": cross_source,
            })

        all_items = items_out + list(cloud_items.values())
        summary = {
            "groups_matched": len(matched_meta),
            "candidate_families": len(all_items),
            "copy": sum(1 for it in items_out if it["planned_action"] == "copy" and it["executable"] and not it["blocked"]),
            "move": sum(1 for it in items_out if it["planned_action"] == "move" and it["executable"] and not it["blocked"]),
            "skip": sum(1 for it in all_items if it["planned_action"] == "skip"),
            "skip_identical": sum(1 for it in all_items if it["status"] == "skip_identical"),
            "conflict": sum(1 for it in items_out if it["status"] == "conflict"),
            "pause_blocked": pause_blocked,
            "cloud_skipped": len(cloud_items),
        }
        can_exec = (summary["copy"] + summary["move"]) > 0 and pause_blocked == 0
        blocked_reason = ""
        if pause_blocked:
            blocked_reason = "有 %d 个分组会话存在未决冲突（冲突策略为暂停询问），请先在预演中选择「并存保留」或「本次跳过」，或在分组中调整策略" % pause_blocked
        elif not can_exec:
            blocked_reason = "没有需要写入的新增会话（目标已具备相同副本、成员已在目标账号或本次未命中可迁移项）。"
        clean_items = []
        for it in all_items:
            d = dict(it)
            d.pop("_force_item_mode", None)
            clean_items.append(d)
        # item_extras 通过返回值附带，供 execute_group_plan 读取。
        return {
            "ok": True, "trigger": trigger, "from_uid": from_uid, "target_uid": resolved_t_uid,
            "target_label": t_name, "target_name": t_name, "matched_groups": matched_meta,
            "other_target_groups": other_meta, "summary": summary, "can_execute": can_exec,
            "blocked_reason": blocked_reason, "items": clean_items,
            "item_extras": {it["src_sid"]: it.get("extras") or {} for it in items_out},
        }
    finally:
        con_l.close()


def execute_group_plan(plan: dict, idempotency_key="", switch_op_id=None,
                       kind="group_follow", log=None) -> dict:
    plan = plan or {}
    summary = plan.get("summary") or {}
    if (summary.get("pause_blocked") or 0) > 0:
        _raise("GROUP_CONFLICT_PAUSE", plan.get("blocked_reason") or "分组存在未决 pause 冲突，已安全拦截（0 写入）")
    exec_items = [
        it for it in (plan.get("items") or [])
        if it.get("planned_action") in ("copy", "move") and not it.get("blocked") and it.get("executable", True)
    ]
    if not exec_items:
        return {
            "ok": True, "result": "TRANSFER_DONE", "op_id": None, "moved": 0, "copied": 0, "skipped": len(plan.get("items") or []),
            "items": [], "warnings": ["没有可执行的分组随迁项，0 写入"], "report": "没有需要写入的分组会话",
            "group_summary": summary,
        }
    ids = [it["src_sid"] for it in exec_items]
    item_modes = {it["src_sid"]: it.get("item_mode") or "copy" for it in exec_items}
    item_actions = {it["src_sid"]: it.get("planned_action") or "copy" for it in exec_items}
    decisions = {it["src_sid"]: (it.get("decision") or "keep_both") for it in exec_items}
    extras_union = dict(DEFAULT_EXTRAS)
    item_extras = plan.get("item_extras") or {}
    for it in exec_items:
        ex = item_extras.get(it["src_sid"]) or {}
        for k in extras_union:
            extras_union[k] = bool(extras_union[k] or ex.get(k))
    item_extras_map = {it["src_sid"]: dict(item_extras.get(it["src_sid"]) or {}) for it in exec_items}
    item_group_names = {it["src_sid"]: list(it.get("group_names") or []) for it in exec_items}
    spec = {
        "to_uid": plan.get("target_uid"), "to_name": plan.get("target_name") or plan.get("target_label"),
        "from_uid": plan.get("from_uid"), "ids": ids, "all": False,
        "mode": "copy" if any(v == "copy" for v in item_modes.values()) else "move",
        "item_modes": item_modes, "item_actions": item_actions, "decisions": decisions,
        "extras": extras_union, "item_extras": item_extras_map, "item_group_names": item_group_names,
        "strict": False, "kind": kind, "trigger": plan.get("trigger") or "manual",
        "idempotency_key": idempotency_key or None, "switch_op_id": switch_op_id,
    }
    res = execute_transfer(spec)
    if switch_op_id and res.get("op_id"):
        with contextlib.suppress(Exception):
            attach_switch(batch_op_id=res["op_id"], switch_op_id=switch_op_id, to_name=plan.get("target_name"))
    res["group_summary"] = summary
    if callable(log):
        with contextlib.suppress(Exception):
            log(res.get("report") or "分组随迁完成")
    return res


def run_groups(trigger, target_uid, from_uid=None, target_name=None,
               group_ids=None, item_overrides=None, idempotency_key="") -> dict:
    plan = plan_groups(trigger=trigger, target_uid=target_uid, from_uid=from_uid, target_name=target_name,
                       group_ids=group_ids, item_overrides=item_overrides)
    return execute_group_plan(plan, idempotency_key=idempotency_key or "", kind="group_manual")

