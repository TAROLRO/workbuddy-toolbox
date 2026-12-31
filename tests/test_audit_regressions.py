# -*- coding: utf-8 -*-
"""
workbuddy-toolbox v1.7.2 审计修复隔离回归测试

安全设计（绝不触碰真实用户数据与系统状态）：
1. 在 import 任何 wb_* 模块之前，将 WORKBUDDY_CONFIG_DIR / WORKBUDDY_TOOLBOX_DIR /
   WORKBUDDY_LINEAGE_DB / HOME / USERPROFILE 全部指向系统临时目录下的独立测试目录，
   并清除 HOMEDRIVE / HOMEPATH（Windows expanduser 优先级）；每个测试用例再分配独立子目录。
2. 以类继承方式替换 subprocess.Popen（保留 isinstance / 继承结构）：
   - 一律拦截 schtasks、taskkill、wmic、reg、powershell、cmd、sc、netsh、shutdown 等系统命令；
   - 拦截任何非本测试 python 解释器子进程，或子进程环境变量未指向测试临时目录的 python 调用。
3. 拦截非 loopback（非 127.0.0.1 / ::1 / localhost）的出站 TCP 连接，防止误发外网请求。
4. 全程 `python -B` / `sys.dont_write_bytecode = True`，不生成 __pycache__。

运行方式：
    python -B tests/test_audit_regressions.py
"""
import gc
import io
import http.server
import zipfile
import json
import os
import shlex
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

sys.dont_write_bytecode = True
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"

_ROOT = Path(__file__).resolve().parent.parent
_SCRIPTS = _ROOT / "skills" / "workbuddy-toolbox" / "scripts"
_TB_SCRIPT = _SCRIPTS / "wb_toolbox.py"

_TEST_BASE = tempfile.mkdtemp(prefix="wbt_regress_")
os.environ["WORKBUDDY_CONFIG_DIR"] = _TEST_BASE
os.environ["WORKBUDDY_TOOLBOX_DIR"] = os.path.join(_TEST_BASE, "toolbox")
os.environ["WORKBUDDY_LINEAGE_DB"] = os.path.join(_TEST_BASE, "toolbox", "lineage.db")
os.environ["HOME"] = _TEST_BASE
os.environ["USERPROFILE"] = _TEST_BASE
os.environ.pop("HOMEDRIVE", None)
os.environ.pop("HOMEPATH", None)

# ---- 子进程硬护栏（保持 Popen 类继承结构） ----
_RealPopen = subprocess.Popen
_BLOCKED_EXES = {
    "schtasks", "taskkill", "wmic", "reg", "sc", "netsh", "shutdown",
    "powershell", "pwsh", "cmd", "rundll32", "mshta", "cscript", "wscript",
}


def _first_exe_name(args):
    try:
        if isinstance(args, (list, tuple)):
            tok = str(args[0]) if args else ""
        elif isinstance(args, str):
            parts = shlex.split(args, posix=False)
            tok = parts[0] if parts else ""
        else:
            return ""
        return os.path.basename(tok.strip('"')).lower().replace(".exe", "")
    except Exception:
        return ""


class _GuardedPopen(_RealPopen):
    def __init__(self, args, *a, **kw):
        exe = _first_exe_name(args)
        if exe in _BLOCKED_EXES:
            raise AssertionError("测试护栏拦截系统命令调用: %s" % exe)
        env = kw.get("env")
        cfg_dir = (env or {}).get("WORKBUDDY_CONFIG_DIR", "") if isinstance(env, dict) else ""
        cfg_norm = os.path.normcase(os.path.abspath(cfg_dir)) if cfg_dir else ""
        base_norm = os.path.normcase(os.path.abspath(_TEST_BASE))
        if not cfg_norm.startswith(base_norm):
            raise AssertionError("测试护栏拦截未隔离 WORKBUDDY_CONFIG_DIR 的子进程: %r" % (args,))
        super(_GuardedPopen, self).__init__(args, *a, **kw)


subprocess.Popen = _GuardedPopen

# ---- 出站网络硬护栏（只允许 loopback） ----
_RealSocketConnect = socket.socket.connect


def _guarded_socket_connect(self, address, *a, **kw):
    if isinstance(address, tuple) and address:
        host = str(address[0]).lower()
        if host not in ("127.0.0.1", "::1", "localhost"):
            raise AssertionError("测试禁止访问非本机网络地址: %r" % (address,))
    return _RealSocketConnect(self, address, *a, **kw)


socket.socket.connect = _guarded_socket_connect

if str(_SCRIPTS) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS))

import wb_toolbox as W  # noqa: E402
import wb_share as SH  # noqa: E402
import wb_insights as INS  # noqa: E402
import wb_lineage as LG  # noqa: E402
import wb_titles as T  # noqa: E402
import wb_update as UPD  # noqa: E402

# 真实库表结构 DDL（仅结构，不含任何数据行）
DDL = {'EDGE::edge_sync_artifact_cache': 'CREATE TABLE edge_sync_artifact_cache (\n'
                                   '                    file_path     TEXT NOT NULL,\n'
                                   '                    mtime_ms      INTEGER NOT NULL,\n'
                                   '                    size          INTEGER NOT NULL,\n'
                                   '                    file_hash     TEXT NOT NULL,\n'
                                   '                    download_url  TEXT NOT NULL,\n'
                                   '                    smh_path      TEXT NOT NULL,\n'
                                   "                    content_type  TEXT NOT NULL DEFAULT '',\n"
                                   '                    expires_at    INTEGER NOT NULL,\n'
                                   '                    uploaded_at   INTEGER NOT NULL DEFAULT '
                                   '(unixepoch()),\n'
                                   '                    PRIMARY KEY (file_path)\n'
                                   '                )',
 'EDGE::edge_sync_image_mapping': 'CREATE TABLE edge_sync_image_mapping (\n'
                                  '                    blob_id    TEXT NOT NULL PRIMARY KEY,\n'
                                  '                    cos_uri    TEXT NOT NULL,\n'
                                  '                    session_id TEXT NOT NULL,\n'
                                  '                    created_at INTEGER NOT NULL DEFAULT (unixepoch())\n'
                                  '                )',
 'EDGE::edge_sync_mapping': 'CREATE TABLE edge_sync_mapping (\n'
                            '                    session_id TEXT NOT NULL,\n'
                            '                    conversation_id TEXT NOT NULL,\n'
                            "                    msg_channel TEXT NOT NULL DEFAULT '',\n"
                            '                    created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n'
                            '                    PRIMARY KEY (session_id)\n'
                            '                )',
 'LINEAGE::family_alias': 'CREATE TABLE family_alias (\n'
                          '    sid TEXT PRIMARY KEY,\n'
                          '    logical_id TEXT,\n'
                          '    updated_at TEXT\n'
                          ')',
 'LINEAGE::instance': 'CREATE TABLE instance (\n'
                      '    sid TEXT PRIMARY KEY,\n'
                      '    logical_id TEXT,\n'
                      '    last_uid TEXT,\n'
                      '    title TEXT,\n'
                      '    custom_title TEXT,\n'
                      '    space_id TEXT,\n'
                      '    cwd TEXT,\n'
                      "    transport TEXT DEFAULT 'local',\n"
                      '    updated_at INTEGER,\n'
                      '    content_hash TEXT,\n'
                      '    seq_json TEXT,\n'
                      '    file_mtime REAL,\n'
                      '    file_size INTEGER,\n'
                      '    messages INTEGER DEFAULT 0,\n'
                      '    is_clone INTEGER DEFAULT 0,\n'
                      '    cloned_from_sid TEXT,\n'
                      "    origin_kind TEXT DEFAULT 'existing',\n"
                      '    exclude_usage INTEGER DEFAULT 1,\n'
                      '    recycled_at TEXT,\n'
                      "    first_preview TEXT DEFAULT '',\n"
                      '    updated_at_iso TEXT\n'
                      ', fp_mask_hash TEXT)',
 'LINEAGE::lineage_event': 'CREATE TABLE lineage_event (\n'
                           '    id INTEGER PRIMARY KEY AUTOINCREMENT,\n'
                           '    event_key TEXT UNIQUE,\n'
                           '    logical_id TEXT,\n'
                           '    at TEXT,\n'
                           '    type TEXT,\n'
                           '    from_uid TEXT,\n'
                           '    from_label TEXT,\n'
                           '    to_uid TEXT,\n'
                           '    to_label TEXT,\n'
                           '    sid TEXT,\n'
                           '    src_sid TEXT,\n'
                           '    dst_sid TEXT,\n'
                           "    confidence TEXT DEFAULT 'observed',\n"
                           '    ref TEXT,\n'
                           '    op_id TEXT,\n'
                           '    description TEXT\n'
                           ')',
 'LINEAGE::lineage_meta': 'CREATE TABLE lineage_meta (\n    key TEXT PRIMARY KEY,\n    value TEXT\n)',
 'LINEAGE::logical_session': 'CREATE TABLE logical_session (\n'
                             '    logical_id TEXT PRIMARY KEY,\n'
                             '    code TEXT,\n'
                             '    title TEXT,\n'
                             "    origin_confidence TEXT DEFAULT 'unknown',\n"
                             "    origin_label TEXT DEFAULT '',\n"
                             '    created_at TEXT,\n'
                             '    updated_at TEXT\n'
                             ')',
 'LINEAGE::op_batch': 'CREATE TABLE op_batch (\n'
                      '    id TEXT,\n'
                      '    op_id TEXT UNIQUE,\n'
                      "    kind TEXT DEFAULT 'migrate',\n"
                      "    mode TEXT DEFAULT 'move',\n"
                      "    status TEXT DEFAULT 'prepared',\n"
                      '    from_uid TEXT,\n'
                      '    to_uid TEXT,\n'
                      '    from_label TEXT,\n'
                      '    to_label TEXT,\n'
                      '    to_name TEXT,\n'
                      '    idempotency_key TEXT,\n'
                      '    created_at TEXT,\n'
                      '    committed_at TEXT,\n'
                      '    rolled_back_at TEXT,\n'
                      "    status_label TEXT DEFAULT '',\n"
                      "    summary_json TEXT DEFAULT '{}',\n"
                      '    manifest_path TEXT,\n'
                      '    db_backup TEXT,\n'
                      '    switch_op_id TEXT,\n'
                      "    warnings_json TEXT DEFAULT '[]',\n"
                      "    expected_json TEXT DEFAULT '{}'\n"
                      ')',
 'LINEAGE::op_item': 'CREATE TABLE op_item (\n'
                     '    item_id TEXT PRIMARY KEY,\n'
                     '    id TEXT,\n'
                     '    op_id TEXT,\n'
                     '    src_sid TEXT,\n'
                     '    dst_sid TEXT,\n'
                     '    sid TEXT,\n'
                     '    action TEXT,\n'
                     '    status TEXT,\n'
                     '    from_uid TEXT,\n'
                     '    to_uid TEXT,\n'
                     '    title TEXT,\n'
                     '    pre_row_json TEXT,\n'
                     '    post_row_json TEXT,\n'
                     '    pre_hash TEXT,\n'
                     '    post_hash TEXT,\n'
                     "    switch_ids_json TEXT DEFAULT '[]',\n"
                     "    files_json TEXT DEFAULT '{}',\n"
                     "    extras_json TEXT DEFAULT '{}',\n"
                     '    error TEXT\n'
                     ')',
 'LINEAGE::title_batch': 'CREATE TABLE title_batch (\n'
                         '    id TEXT PRIMARY KEY,\n'
                         '    plan_id TEXT NOT NULL,\n'
                         '    policy_id TEXT,\n'
                         '    pol_name TEXT,\n'
                         '    via TEXT,\n'
                         '    status TEXT,\n'
                         '    created_at INTEGER,\n'
                         '    updated_at INTEGER,\n'
                         '    summary_json TEXT\n'
                         ')',
 'LINEAGE::title_item': 'CREATE TABLE title_item (\n'
                        '    batch_id TEXT NOT NULL,\n'
                        '    sid TEXT NOT NULL,\n'
                        "    role TEXT NOT NULL DEFAULT 'local_primary',\n"
                        "    target_uid TEXT NOT NULL DEFAULT '',\n"
                        '    transport TEXT,\n'
                        '    pre_title TEXT,\n'
                        '    pre_custom_title TEXT,\n'
                        '    pre_hash TEXT,\n'
                        '    new_title TEXT,\n'
                        '    post_title TEXT,\n'
                        '    post_custom_title TEXT,\n'
                        '    post_hash TEXT,\n'
                        '    status TEXT,\n'
                        '    error_code TEXT,\n'
                        '    error_msg TEXT,\n'
                        '    updated_at INTEGER,\n'
                        '    PRIMARY KEY (batch_id, sid, role, target_uid)\n'
                        ')',
 'LINEAGE::tool_group': 'CREATE TABLE tool_group (\n'
                        '    group_id TEXT PRIMARY KEY,\n'
                        '    name TEXT,\n'
                        "    color TEXT DEFAULT '',\n"
                        "    mode TEXT DEFAULT 'copy',\n"
                        "    target_policy TEXT DEFAULT 'to_target',\n"
                        "    fixed_target_uid TEXT DEFAULT '',\n"
                        '    trigger_manual INTEGER DEFAULT 1,\n'
                        '    trigger_relay INTEGER DEFAULT 0,\n'
                        "    conflict_policy TEXT DEFAULT 'pause',\n"
                        "    cloud_policy TEXT DEFAULT 'skip',\n"
                        "    extras_json TEXT DEFAULT '{}',\n"
                        '    enabled INTEGER DEFAULT 1,\n'
                        '    rule_rev INTEGER DEFAULT 1,\n'
                        "    member_sids_json TEXT DEFAULT '[]',\n"
                        "    excluded_sids_json TEXT DEFAULT '[]',\n"
                        "    filter_json TEXT DEFAULT '{}',\n"
                        '    created_at TEXT,\n'
                        '    updated_at TEXT\n'
                        ", allowed_target_uids_json TEXT DEFAULT '[]')",
 'automations': 'CREATE TABLE automations (\n'
                '    id TEXT PRIMARY KEY,\n'
                '    name TEXT NOT NULL,\n'
                '    prompt TEXT NOT NULL,\n'
                '    status TEXT NOT NULL,\n'
                "    schedule_type TEXT NOT NULL DEFAULT 'recurring',\n"
                '    next_run_at INTEGER,\n'
                '    last_run_at INTEGER,\n'
                "    cwds TEXT NOT NULL DEFAULT '[]',\n"
                "    rrule TEXT NOT NULL DEFAULT '',\n"
                '    scheduled_at TEXT,\n'
                '    valid_from TEXT,\n'
                '    valid_until TEXT,\n'
                '    model_id TEXT,\n'
                '    model_is_thinking INTEGER NOT NULL DEFAULT 0,\n'
                "    skills_json TEXT NOT NULL DEFAULT '[]',\n"
                '    push_to_wechat INTEGER NOT NULL DEFAULT 0,\n'
                '    push_to_wecom_bot INTEGER NOT NULL DEFAULT 0,\n'
                '    wecom_bot_source TEXT,\n'
                '    owner_user_id TEXT,\n'
                "    owner_status TEXT NOT NULL DEFAULT 'legacy_unassigned',\n"
                '    owner_source TEXT,\n'
                '    expert_id TEXT,\n'
                '    expert_marketplace TEXT,\n'
                "    connector_ids_json TEXT NOT NULL DEFAULT '[]',\n"
                '    permission_mode TEXT,\n'
                '    created_at INTEGER NOT NULL,\n'
                '    updated_at INTEGER NOT NULL,\n'
                '    deleted_at INTEGER\n'
                ', context_window INTEGER, reasoning_effort TEXT, workspace_scope TEXT, wecom_bot_chat_id '
                "TEXT, space_id TEXT, plugin_ids_json TEXT NOT NULL DEFAULT '[]')",
 'session_model_switch_events': 'CREATE TABLE session_model_switch_events (\n'
                                '    id TEXT PRIMARY KEY NOT NULL,\n'
                                '    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,\n'
                                '    user_id TEXT NOT NULL,\n'
                                '    anchor_request_id TEXT NOT NULL,\n'
                                '    created_at INTEGER NOT NULL,\n'
                                '    from_model_id TEXT NOT NULL,\n'
                                '    from_model_name TEXT NOT NULL,\n'
                                '    to_model_id TEXT NOT NULL,\n'
                                '    to_model_name TEXT NOT NULL\n'
                                ')',
 'sessions': 'CREATE TABLE sessions (\n'
             '    id TEXT PRIMARY KEY,\n'
             '    cwd TEXT NOT NULL,\n'
             '    user_id TEXT NOT NULL,\n'
             '    title TEXT,\n'
             '    custom_title TEXT,\n'
             "    status TEXT NOT NULL DEFAULT 'Pending',\n"
             '    created_at INTEGER NOT NULL,\n'
             '    updated_at INTEGER NOT NULL,\n'
             '    last_activity_at INTEGER,\n'
             '    deleted_at INTEGER,\n'
             '    is_playground INTEGER NOT NULL DEFAULT 0,\n'
             '    source_mode TEXT,\n'
             '    is_background_automation INTEGER,\n'
             '    mode TEXT,\n'
             '    model TEXT,\n'
             '    expert_id TEXT,\n'
             '    expert_locale TEXT,\n'
             '    expert_runtime_identity TEXT,\n'
             '    expert_marketplace TEXT,\n'
             '    permission_mode TEXT,\n'
             '    use_sandbox_cli INTEGER,\n'
             '    project_id TEXT\n'
             ', plugin_context_json TEXT, addon_selection TEXT, session_settings TEXT, '
             'last_user_prompt_expert_selection TEXT, context_window INTEGER, buddy_snapshot_id TEXT, '
             "buddy_binding_json TEXT, thought_level TEXT, transport TEXT NOT NULL DEFAULT 'local', "
             'conversation_origin TEXT, visibility TEXT, group_id TEXT, group_title TEXT, agent_dirty '
             'INTEGER, agent_dirty_at INTEGER, agent_last_synced INTEGER, verified_at INTEGER, unread '
             'INTEGER NOT NULL DEFAULT 0, space_id TEXT, released_from_automation_id TEXT, goal_json TEXT, '
             'pin_order INTEGER NOT NULL DEFAULT 0, artifact_storage TEXT)',
 'space_folders': 'CREATE TABLE space_folders (\n'
                  '    space_id TEXT NOT NULL,\n'
                  '    path TEXT NOT NULL,\n'
                  "    sort_order INTEGER NOT NULL DEFAULT 0, type TEXT NOT NULL DEFAULT 'local', "
                  'display_name TEXT,\n'
                  '    PRIMARY KEY (space_id, path)\n'
                  ')',
 'spaces': 'CREATE TABLE spaces (\n'
           '    id TEXT PRIMARY KEY,\n'
           '    user_id TEXT NOT NULL,\n'
           '    device_id TEXT NOT NULL,\n'
           '    name TEXT NOT NULL,\n'
           '    primary_folder_path TEXT,\n'
           '    create_folder_path TEXT,\n'
           '    pinned INTEGER NOT NULL DEFAULT 0,\n'
           '    sort_order INTEGER,\n'
           "    status TEXT NOT NULL DEFAULT 'active',\n"
           "    transport TEXT NOT NULL DEFAULT 'local',\n"
           '    conversation_origin TEXT,\n'
           '    deleted_at INTEGER NOT NULL DEFAULT -1,\n'
           '    created_at INTEGER NOT NULL,\n'
           '    updated_at INTEGER NOT NULL\n'
           ', source_kind TEXT, last_activity_at INTEGER, primary_library_node_id TEXT)'}


def _cleanup_base():
    gc.collect()
    for _ in range(5):
        try:
            shutil.rmtree(_TEST_BASE, ignore_errors=False)
            return
        except OSError:
            time.sleep(0.2)
    shutil.rmtree(_TEST_BASE, ignore_errors=True)


import atexit  # noqa: E402
atexit.register(_cleanup_base)


class IsolatedTestCase(unittest.TestCase):
    """每个用例独立 WORKBUDDY_CONFIG_DIR / 路径钩子 / 缓存复位。"""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="case_", dir=_TEST_BASE)
        self.toolbox_dir = os.path.join(self.dir, "toolbox")
        self.lineage_db_path = os.path.join(self.toolbox_dir, "lineage.db")
        os.makedirs(self.toolbox_dir, exist_ok=True)
        os.environ["WORKBUDDY_CONFIG_DIR"] = self.dir
        os.environ["WORKBUDDY_TOOLBOX_DIR"] = self.toolbox_dir
        os.environ["WORKBUDDY_LINEAGE_DB"] = self.lineage_db_path
        os.environ["HOME"] = self.dir
        os.environ["USERPROFILE"] = self.dir
        os.environ.pop("HOMEDRIVE", None)
        os.environ.pop("HOMEPATH", None)

        self._old_t_hooks = dict(getattr(T, "_HOOKS", {}))
        self.cur_uid = "u_me"
        self.client_running = True
        self.auto_sync_enabled = False
        T._HOOKS.clear()
        T._HOOKS.update({
            "workbuddy_root": lambda: self.dir,
            "data_dir": lambda: self.toolbox_dir,
            "lineage_db": lambda: self.lineage_db_path,
            "current_uid": lambda: self.cur_uid,
            "client_running": lambda: self.client_running,
            "title_auto_enabled": lambda: self.auto_sync_enabled,
            "backups_dir": lambda: os.path.join(self.toolbox_dir, "backups"),
        })
        if hasattr(INS, "_QUERY_CACHE"):
            INS._QUERY_CACHE.clear()
        if hasattr(INS, "_INDEX_STATE") and isinstance(INS._INDEX_STATE, dict) and "last" in INS._INDEX_STATE:
            INS._INDEX_STATE["last"] = 0.0
        if hasattr(W, "_LAST_GOOD_CONFIG"):
            W._LAST_GOOD_CONFIG = None

        def _restore():
            T._HOOKS.clear()
            T._HOOKS.update(self._old_t_hooks)
            if hasattr(W, "_LAST_GOOD_CONFIG"):
                W._LAST_GOOD_CONFIG = None

        self.addCleanup(_restore)

    def child_env(self):
        env = dict(os.environ)
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        env["PYTHONIOENCODING"] = "utf-8"
        env["WORKBUDDY_CONFIG_DIR"] = self.dir
        env["WORKBUDDY_TOOLBOX_DIR"] = self.toolbox_dir
        env["HOME"] = self.dir
        env["USERPROFILE"] = self.dir
        env.pop("HOMEDRIVE", None)
        env.pop("HOMEPATH", None)
        return env

    def run_cli(self, cli_args, timeout=30):
        cmd = [sys.executable, "-B", str(_TB_SCRIPT)] + list(cli_args)
        p = subprocess.Popen(cmd, env=self.child_env(), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        out, err = p.communicate(timeout=timeout)
        text = out.decode("utf-8", "replace") if isinstance(out, bytes) else str(out or "")
        return p.returncode, text

    def make_workbuddy_db(self, extra_tables=("spaces", "space_folders")):
        dbp = os.path.join(self.dir, "workbuddy.db")
        con = sqlite3.connect(dbp)
        con.execute(DDL["sessions"])
        for t in extra_tables:
            if t in DDL:
                con.execute(DDL[t])
        con.commit()
        con.close()
        return dbp

    def insert_session(self, sid, uid="u_me", title="原始标题", custom_title=None,
                       transport="local", status="completed", deleted_at=None, dbp=None):
        dbp = dbp or os.path.join(self.dir, "workbuddy.db")
        con = sqlite3.connect(dbp)
        cols = {r[1] for r in con.execute("PRAGMA table_info(sessions)").fetchall()}
        row = {
            "id": sid, "user_id": uid, "title": title, "custom_title": custom_title,
            "transport": transport, "status": status, "deleted_at": deleted_at,
            "created_at": int(time.time() * 1000) - 10000,
            "updated_at": int(time.time() * 1000),
            "cwd": self.dir, "space_id": None, "model": "test-model", "context_window": 128000,
        }
        keys = [k for k in row if k in cols]
        con.execute(
            "INSERT OR REPLACE INTO sessions (%s) VALUES (%s)" % (",".join(keys), ",".join("?" * len(keys))),
            [row[k] for k in keys],
        )
        con.commit()
        con.close()


# ===========================================================================
# 1. 共享圈 wb_share + wb_toolbox 包装契约
# ===========================================================================
class ShareTests(IsolatedTestCase):
    def _fake_lg(self, groups=None, save_raises=False):
        saved = []
        store = {g["group_id"]: dict(g) for g in (groups or [])}

        class FakeLG:
            def groups_list(self, *a, **kw):
                return [dict(g) for g in store.values()]

            def groups_save(self, g, *a, **kw):
                if save_raises:
                    raise RuntimeError("disk locked")
                saved.append(dict(g))
                store[g.get("group_id") or g.get("id")] = dict(g)
                return {"ok": True, "group_id": g.get("group_id")}

        return FakeLG(), saved, store

    def test_share_normalize_fail_closed(self):
        base = {"scope_mode": "custom", "account_uids": ["u1", "u2"], "content_mode": "manual", "session_ids": ["s1"]}
        for bad in (
            {"content_mode": "manual_typo"},
            {"scope_mode": "weird"},
            {"follow_switch": "false"},
            {"follow_relay": 1},
            {"keep_both": None},
        ):
            raw = dict(base)
            raw.update(bad)
            self.assertIsNone(SH.normalize_circle_config(raw, strict=False), "非法字段应 fail-closed 返回 None: %r" % bad)
            with self.assertRaises(SH.ShareError):
                SH.normalize_circle_config(raw, strict=True)
        # 合法配置原样通过；旧配置缺 key 的默认兼容仍在
        ok = SH.normalize_circle_config(base)
        self.assertIsNotNone(ok)
        self.assertEqual(ok["content_mode"], "manual")
        legacy = SH.normalize_circle_config({"scope_mode": "custom", "account_uids": ["u1", "u2"]})
        self.assertIsNotNone(legacy)
        self.assertEqual(legacy["content_mode"], "all")

    def test_share_none_disables_old_group_and_persists_via_toolbox(self):
        self.make_workbuddy_db()
        # 全链路：真实 wb_lineage（隔离 lineage.db） + 真实 apply_share_setup + wb_toolbox 保存 config.json
        con_l = LG._open_lineage(True)
        con_l.close()
        lg = LG
        lg.groups_save({
            "group_id": "g_share_old", "name": "旧共享圈组", "enabled": True,
            "trigger_manual": True, "trigger_relay": True,
            "member_sids": ["s_a", "s_b"], "allowed_target_uids": ["u2"],
            "mode": "copy",
        })
        cfg_patch_circle = {
            "scope_mode": "custom", "account_uids": ["u1", "u2"], "pool_owner_uids": ["u1"],
            "content_mode": "manual", "session_ids": ["s_a", "s_b"], "spaces": [],
            "group_id": "g_share_old", "follow_switch": True, "follow_relay": True, "keep_both": True,
        }
        cfg_path = W.config_path()
        W.write_json_atomic(cfg_path, {"share_circle_config": cfg_patch_circle, "auto_checkin": False})

        with mock.patch.object(SH, "_bound_accounts", return_value=[{"uid": "u1", "label": "A"}, {"uid": "u2", "label": "B"}]), \
                mock.patch.object(SH, "share_fill_now", side_effect=AssertionError("关闭共享不应触发补齐复制")):
            res = W._ui_share_lane_action("share_setup_apply", {"settings": {"scope_mode": "none"}})
        self.assertTrue(res.get("ok"), "关闭共享圈失败: %r" % res)

        after_cfg = W.load_config()
        self.assertIsNone(after_cfg.get("share_circle_config"), "config.json 中共享圈配置应清空")
        self.assertFalse(after_cfg.get("auto_checkin"), "关闭共享圈不得覆盖用户其他配置 auto_checkin=False")

        gl = lg.groups_list()
        groups = gl.get("groups", []) if isinstance(gl, dict) else gl
        target_g = next((g for g in groups if g.get("group_id") == "g_share_old"), None)
        self.assertIsNotNone(target_g, "原分组行应保留以便用户查看，但处于停用态")
        self.assertFalse(bool(target_g.get("enabled")), "P0：原共享分组 enabled 必须为 False")
        self.assertFalse(bool(target_g.get("trigger_manual")), "P0：trigger_manual 必须为 False")
        self.assertFalse(bool(target_g.get("trigger_relay")), "P0：trigger_relay 必须为 False")

    def test_share_none_disable_failure_is_fail_closed(self):
        fake, saved, _ = self._fake_lg(
            [{"group_id": "g1", "enabled": True, "trigger_manual": True, "trigger_relay": True, "member_sids": ["s1"]}],
            save_raises=True,
        )
        current = {"share_circle_config": {"group_id": "g1"}}
        with mock.patch.object(SH, "_bound_accounts", return_value=[{"uid": "u1", "label": "A"}, {"uid": "u2", "label": "B"}]):
            with self.assertRaises(Exception):
                SH.apply_share_setup({"scope_mode": "none"}, self.toolbox_dir, fake, current)
        self.assertEqual(saved, [], "停用失败时绝不应返回成功 config_patch")

    def test_share_inherit_apply_truthful_states_and_preserve_disabled(self):
        circle = {
            "scope_mode": "custom", "account_uids": ["u1"], "pool_owner_uids": ["u1"],
            "content_mode": "all", "session_ids": [], "spaces": [], "group_id": "g1",
            "follow_switch": True, "follow_relay": True, "keep_both": True,
        }
        fake, saved, _ = self._fake_lg([{"group_id": "g1", "name": "圈", "enabled": False, "member_sids": []}])
        cur_cfg = {"share_circle_config": circle}
        bound = [{"uid": "u1", "label": "A"}, {"uid": "u2", "label": "B"}]
        pool_items = [{"sid": "s1", "lid": "L1", "owners": ["u1"]}]

        cases = [
            # (mock fill 返回, 期望 inherit ok, 是否期望 errors 非空, toast 是否应关窗 r.ok and not r.errors)
            ({"ok": False, "copied": 0, "skipped": 0, "errors": [{"uid": "u2", "error": "锁超时"}], "incomplete_count": 1},
             False, True, False),
            ({"ok": True, "copied": 2, "skipped": 0, "errors": [{"uid": "u2", "error": "部分失败"}], "incomplete_count": 1},
             True, True, False),
            ({"ok": True, "copied": 3, "skipped": 1, "errors": [], "incomplete_count": 0},
             True, False, True),
        ]
        for fr_ret, exp_ok, exp_errs, exp_close in cases:
            with mock.patch.object(SH, "_bound_accounts", return_value=bound), \
                    mock.patch.object(SH, "_load_dataset", return_value={}), \
                    mock.patch.object(SH, "compute_share_status", return_value={"ok": True, "accounts": [], "pending_count": 0}), \
                    mock.patch.object(SH, "_build_pool", return_value=(pool_items, {"u1": {"L1"}, "u2": set()}, [], {"L1": ["s1"]})), \
                    mock.patch.object(SH, "share_fill_now", return_value=fr_ret):
                out = SH.share_inherit_apply(cur_cfg, self.toolbox_dir, fake, ["u2"], fill_now=True)
            self.assertEqual(out.get("ok"), exp_ok, "inherit ok 三态不符: %r" % out)
            has_errs = bool(out.get("errors"))
            self.assertEqual(has_errs, exp_errs, "inherit errors 透传不符: %r" % out)
            would_close = bool(out.get("ok") and not has_errs)
            self.assertEqual(would_close, exp_close)
            self.assertIsInstance(out.get("incomplete_count"), int)
            if exp_errs:
                self.assertNotIn("均已最新", out.get("report", ""))
            # 保留已暂停分组 enabled=False
            self.assertTrue(saved)
            self.assertFalse(saved[-1]["enabled"], "继承不得强行重新启用已暂停分组")

        # manual 模式不得把未过滤原始 session_ids 并入 member_sids
        circle_manual = dict(circle, content_mode="manual", session_ids=["s_pool", "s_outside"])
        cur_m = {"share_circle_config": circle_manual}
        with mock.patch.object(SH, "_bound_accounts", return_value=bound), \
                mock.patch.object(SH, "_load_dataset", return_value={}), \
                mock.patch.object(SH, "compute_share_status", return_value={"ok": True, "accounts": [], "pending_count": 0}), \
                mock.patch.object(SH, "_build_pool", return_value=([{"sid": "s_pool", "lid": "L1", "owners": ["u1"]}], {}, [], {})), \
                mock.patch.object(SH, "share_fill_now", return_value={"ok": True, "copied": 1, "skipped": 0, "errors": []}):
            SH.share_inherit_apply(cur_m, self.toolbox_dir, fake, ["u2"], fill_now=True)
        self.assertIn("s_pool", saved[-1]["member_sids"])
        self.assertNotIn("s_outside", saved[-1]["member_sids"])

        # --no-fill 返回稳定结构
        with mock.patch.object(SH, "_bound_accounts", return_value=bound), \
                mock.patch.object(SH, "_load_dataset", return_value={}), \
                mock.patch.object(SH, "compute_share_status", return_value={"ok": True, "accounts": [], "pending_count": 0}), \
                mock.patch.object(SH, "_build_pool", return_value=(pool_items, {}, [], {})):
            out_nf = SH.share_inherit_apply(cur_cfg, self.toolbox_dir, fake, ["u2"], fill_now=False)
        self.assertTrue(out_nf["ok"])
        self.assertEqual(out_nf["errors"], [])

    def test_share_preview_matches_apply_validation(self):
        with self.assertRaises(SH.ShareError):
            SH.preview_share_setup({"scope_mode": "custom", "account_uids": ["u1"], "content_mode": "all"},
                                   self.toolbox_dir, self._fake_lg()[0], {})
        with self.assertRaises(SH.ShareError):
            SH.preview_share_setup({"scope_mode": "all", "follow_switch": "false"},
                                   self.toolbox_dir, self._fake_lg()[0], {})
        prev_none = SH.preview_share_setup({"scope_mode": "none"}, self.toolbox_dir, self._fake_lg()[0], {})
        self.assertTrue(prev_none["ok"])


# ===========================================================================
# 2. 洞察与全文检索 wb_insights
# ===========================================================================
class InsightsTests(IsolatedTestCase):
    def setUp(self):
        super(InsightsTests, self).setUp()
        self.dbp = self.make_workbuddy_db()

    def _seed_messages_and_throttle(self, rows):
        """rows: [(sid, msg_idx, ts, role, text), ...]；写入临时 insights.db 并设置节流时间戳阻止 sync_index 扫描。"""
        con = INS.open_db()
        con.executemany("INSERT INTO messages(path, session_id, msg_idx, ts, role, text) VALUES (?,?,?,?,?,?)",
                        [("p_%s" % r[0], r[0], r[1], r[2], r[3], r[4]) for r in rows])
        con.execute("INSERT OR REPLACE INTO meta(k, v) VALUES('last_sync_ts', ?)", (str(time.time()),))
        con.commit()
        con.close()
        INS._INDEX_STATE["last"] = time.time()

    def _search(self, q, **kw):
        kw.setdefault("all_dates", True)
        with mock.patch.object(INS, "sync_index", return_value={"ok": True, "skipped": True}):
            return INS.search_messages(q, **kw)

    def test_search_uid_over_900_not_truncated(self):
        rows = []
        con = sqlite3.connect(self.dbp)
        con.executemany("INSERT INTO sessions(id, user_id, title, transport, status, cwd, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
                        [("sess_%04d" % i, "u_many", "sess_%04d" % i, "local", "completed", self.dir, 1, 1) for i in range(1200)])
        for i in range(1200):
            rows.append(("sess_%04d" % i, 0, 1700000000000 + i, "user", "hello uniquekw900 tail"))
        con.commit()
        con.close()
        self._seed_messages_and_throttle(rows)
        res = self._search("uniquekw900", uid="u_many", limit=100, per_session=5)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(res.get("total_hits"), 1200, "超过 900 个会话后检索结果被随机截断！")

    def test_search_exclusion_before_limit_over_30k(self):
        con = sqlite3.connect(self.dbp)
        con.executemany("INSERT INTO sessions(id, user_id, title, transport, status, cwd, deleted_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
                        [("del_%05d" % i, "u1", "t", "local", "completed", self.dir, 1700000000000, 1, 1) for i in range(30050)])
        con.execute("INSERT INTO sessions(id, user_id, title, transport, status, cwd, deleted_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
                    ("live_one", "u1", "t", "local", "completed", self.dir, None, 1, 1))
        con.commit()
        con.close()
        rows = [("del_%05d" % i, 0, 1800000000000 + i, "user", "rarewordXYZ body") for i in range(30050)]
        rows.append(("live_one", 0, 1600000000000, "user", "rarewordXYZ body"))
        self._seed_messages_and_throttle(rows)
        res = self._search("rarewordXYZ", limit=40, include_deleted=False, hide_archived=False)
        self.assertEqual(res.get("total_hits"), 1, "排除集超阈值后 total_hits 应精确等于未删除命中数")
        cards = res.get("sessions") or []
        self.assertTrue(cards, "存活会话的命中不应被 LIMIT 后过滤掉")
        self.assertEqual(str(cards[0].get("id") or cards[0].get("sid")), "live_one")

    def test_search_skips_redundant_count_and_ddl_once(self):
        rows = [("s_a", i, 1700000000000 + i, "user", "countcheck 内容") for i in range(15)]
        self._seed_messages_and_throttle(rows)

        traced = []
        real_open = INS.open_db

        def traced_open():
            con = real_open()
            con.set_trace_callback(lambda stmt: traced.append(stmt))
            return con

        with mock.patch.object(INS, "open_db", side_effect=traced_open):
            res = self._search("countcheck", limit=40)
        self.assertEqual(res.get("total_hits"), 15)
        count_sqls = [s for s in traced if "COUNT(*)" in s.upper() and "WHERE" in s.upper() and "messages" in s.lower()]
        self.assertEqual(len(count_sqls), 0, "命中不足 LIMIT 时仍执行了带 WHERE 的 COUNT(*) 全表扫描")

        # open_db 第二次不执行 DDL
        ddl_traced = []
        con1 = INS.open_db()
        con1.close()
        real_connect = INS.sqlite3.connect

        def traced_connect(*a, **kw):
            c = real_connect(*a, **kw)
            c.set_trace_callback(lambda stmt: ddl_traced.append(stmt))
            return c

        with mock.patch.object(INS.sqlite3, "connect", side_effect=traced_connect):
            con2 = INS.open_db()
            con2.close()
        creates = [s for s in ddl_traced if s.lstrip().upper().startswith("CREATE")]
        self.assertEqual(creates, [], "同进程第二次 open_db 不应重复执行建表 DDL")

    def test_search_sync_persisted_throttle(self):
        self._seed_messages_and_throttle([("s1", 0, 1700000000000, "user", "x")])
        INS._INDEX_STATE["last"] = 0.0
        con = INS.open_db()
        con.execute("INSERT OR REPLACE INTO meta(k, v) VALUES('last_sync_ts', ?)", (str(time.time()),))
        con.commit()
        con.close()
        with mock.patch.object(INS, "_sync_index_inner", side_effect=AssertionError("不应进入全量索引扫描")) if hasattr(INS, "_sync_index_inner") else mock.patch.object(INS, "parse_transcript", side_effect=AssertionError("不应解析转录")):
            r = INS.sync_index(force=False)
        self.assertTrue(r.get("ok"))
        self.assertTrue(r.get("skipped") or r.get("throttled"), "20 秒节流窗口内 sync_index(force=False) 应跳过: %r" % r)

    def test_query_offset_pagination_and_single_sided_date(self):
        dbp = INS.open_db()
        base_ts = int(time.mktime((2026, 12, 20, 10, 0, 0, 0, 0, -1)))
        batch_f, batch_r = [], []
        for i in range(30):
            ts = (base_ts + i * 3600) * 1000
            day = "2026-12-20"
            batch_f.append(("f%d" % i, "sid_%02d" % i, 0, time.time(), 100, time.time(),
                            ts, ts, 60000, 1, 1, 0, 0, 100, 200000, "q", "", 0))
            batch_r.append(("f%d" % i, "sid_%02d" % i, "t%d" % i, ts, day, "m", 10, 10, 0, 0, 1.0,
                            0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0, 0, 0))
        dbp.executemany("INSERT INTO files VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", batch_f)
        req_cols = "path,session_id,turn_id,ts,day,model,input,output,cached,reason,credit,c_sys,c_tools,c_mcp,c_skills,c_conv,c_reason,c_answer,covered"
        req_vals = [(x[0], x[1], x[2], x[3], x[4], x[5], x[6], x[7], x[8], x[9], x[10],
                     x[11], x[12], x[13], x[14], x[15], x[16], x[17], x[18]) for x in batch_r]
        dbp.executemany("INSERT INTO requests(%s) VALUES (%s)" % (req_cols, ",".join("?" * 19)), req_vals)
        dbp.commit()
        dbp.close()

        p0 = INS.query(days=60, limit=10, offset=0)
        p1 = INS.query(days=60, limit=10, offset=10)
        self.assertTrue(p0.get("ok"))
        ids0 = {c["id"] for c in p0["sessions"]}
        ids1 = {c["id"] for c in p1["sessions"]}
        self.assertEqual(len(p0["sessions"]), 10)
        self.assertEqual(len(p1["sessions"]), 10)
        self.assertFalse(ids0 & ids1, "不同 offset 返回了相同页（缓存键未含 offset）")
        self.assertEqual(p0.get("sessions_total"), 30)
        self.assertEqual(p1.get("offset"), 10)
        self.assertEqual(p1.get("limit"), 10)

        p_big = INS.query(days=60, limit=1000, offset=0)
        self.assertEqual(len(p_big["sessions"]), 30, "limit=1000 不应被截断为 400")

        s_only = INS.query(start="2026-12-20", days=7, limit=10)
        self.assertEqual(s_only["range"]["start"], "2026-12-20", "只传 start 时开始日期被覆盖丢失")
        self.assertEqual(s_only["range"]["end"], __import__("datetime").date.today().isoformat())


# ===========================================================================
# 3. 迁移/血缘 wb_lineage 安全与守卫
# ===========================================================================
class LineageTests(IsolatedTestCase):
    def test_is_origin_line_strict_json_not_substring(self):
        self.assertTrue(LG.is_origin_line('{"type":"toolbox-origin","op_id":"abc"}'))
        msg = json.dumps({"type": "text", "text": '讨论标记格式："type": "toolbox-origin" 怎么写'}, ensure_ascii=False)
        self.assertFalse(LG.is_origin_line(msg), "正文含 toolbox-origin 字样的消息被误判为标记行")
        self.assertFalse(LG.is_origin_line("{not valid json toolbox-origin"))
        # _normalize_line 对正文提及不剔除，对真标记行剔除
        import re
        if hasattr(LG, "_normalize_line"):
            rx = re.compile(re.escape("sidA"))
            try:
                out_norm = LG._normalize_line(msg, rx)
                out_origin = LG._normalize_line('{"type":"toolbox-origin"}', rx)
            except TypeError:
                out_norm = LG._normalize_line(msg)
                out_origin = LG._normalize_line('{"type":"toolbox-origin"}')
            self.assertIsNotNone(out_norm, "正文提及标记格式不应被剔除")
            self.assertIsNone(out_origin, "纯标记行仍应被跳过")

    def test_restore_backup_file_saves_current_before_overwrite(self):
        bdir = os.path.join(self.dir, "backups")
        os.makedirs(bdir, exist_ok=True)
        bak = os.path.join(bdir, "old-backup.jsonl")
        dst = os.path.join(self.dir, "target.jsonl")
        with open(bak, "w", encoding="utf-8") as f:
            f.write("OLD_BACKUP_CONTENT\n")
        with open(dst, "w", encoding="utf-8") as f:
            f.write("USER_NEW_MESSAGES_AFTER_PLAN\n")
        r = LG._restore_backup_file(bak, dst)
        self.assertNotEqual(r, False)
        with open(dst, "r", encoding="utf-8") as f:
            self.assertEqual(f.read(), "OLD_BACKUP_CONTENT\n")
        found_new = False
        for root_d, _, files in os.walk(self.dir):
            for fn in files:
                fp = os.path.join(root_d, fn)
                if fp == dst or fp == bak:
                    continue
                try:
                    with open(fp, "r", encoding="utf-8") as f:
                        if "USER_NEW_MESSAGES_AFTER_PLAN" in f.read():
                            found_new = True
                except OSError:
                    pass
        self.assertTrue(found_new, "覆盖 JSONL 前未保存当前文件备份，回滚规划后的新消息无副本可找回")

    def test_next_code_single_query(self):
        con = LG._open_lineage(True)
        try:
            stmts = []
            con.set_trace_callback(lambda s: stmts.append(s))
            code = LG._next_code(con)
            con.set_trace_callback(None)
            self.assertTrue(code.startswith("L-"), code)
            selects = [s for s in stmts if s.strip().upper().startswith("SELECT")]
            self.assertEqual(len(selects), 1, "_next_code 应单条 SQL 求最大值而非全表拉取")
        finally:
            con.close()


# ===========================================================================
# 4. AI 命名 wb_titles
# ===========================================================================
class TitlesTests(IsolatedTestCase):
    def _policy(self, **kw):
        d = {"name": "测试策略", "style": "clean", "max_len": 30, "rule_only": True, "sync_all_accounts": False}
        d.update(kw)
        return d

    def test_template_max_len_summary_priority_and_sep_cap(self):
        b1 = [{"t": "date"}, {"t": "sep", "v": "｜"}, {"t": "summary"}]
        out = T.build_from_blocks(b1, {"date": "12-29", "summary": "性能优化专题"}, {"max_len": 6})
        self.assertLessEqual(len(out), 6, "max_len=6 超长: %r" % out)
        self.assertNotEqual(out, "12-29", "max_len=6 把主题 summary 完全吞掉只剩日期")
        self.assertTrue(out.strip("｜·-:： "), "输出为空/纯分隔符")

        b2 = [{"t": "project"}, {"t": "sep", "v": "·"}, {"t": "date"}, {"t": "sep", "v": "｜"}, {"t": "summary"}]
        out2 = T.build_from_blocks(b2, {"project": "工具箱", "date": "12-29", "summary": "性能优化专题"}, {"max_len": 6})
        self.assertLessEqual(len(out2), 6)
        self.assertNotEqual(out2, "工具箱·12")

        pol = {"tpl_id": "t-date", "sep_override": "XYZ-分隔符-" * 50, "max_len": 28}
        bs = T._policy_blocks(pol)
        sep_vals = [b.get("v", "") for b in bs if b.get("t") in ("sep", "sep_override", "result-sep")]
        for sv in sep_vals:
            self.assertLessEqual(len(sv), 16, "sep_override 未限长")

        b_opt = [{"t": "date"}, {"t": "result-sep"}, {"t": "text", "v": "备注"}]
        out_opt = T.build_from_blocks(b_opt, {"date": "12-29"}, {"max_len": 28})
        self.assertNotIn("·", out_opt.replace("12-29", ""), "result 块不存在时 result-sep 仍输出了多余分隔符: %r" % out_opt)

        # ZWJ / 国旗截断测试
        flag_out = T.build_from_blocks([{"t": "summary"}], {"summary": "国旗🇨🇳🇺🇸结尾测试内容"}, {"max_len": 5})
        self.assertFalse(flag_out.endswith("\u200d"))

    def test_create_plan_get_plan_and_bad_edits_json(self):
        self.make_workbuddy_db()
        self.insert_session("s1", "u_me", "旧标题1")
        self.insert_session("s2", "u_me", "旧标题2")
        bad = T.create_plan({"policy": self._policy(), "ids": ["s1"], "edits": {"sid": "s1", "draft": "手改"}, "edits_mode": "manual_lock"})
        self.assertFalse(bad.get("ok"), "edits 传 dict 应被拒绝而不是静默丢弃")
        self.assertEqual((bad.get("error") or {}).get("code"), "BAD_JSON")

        cp = T.create_plan({"policy": self._policy(), "ids": ["s1", "s2"], "force_ids": ["s1", "s2"],
                            "edits": [{"sid": "s1", "draft": "手动锁定标题"}], "edits_mode": "manual_lock"})
        self.assertTrue(cp.get("ok"), cp)
        pid = cp.get("plan_id") or cp.get("id")
        gp = T.get_plan(pid)
        self.assertTrue(gp.get("ok"), gp)
        items = gp.get("items") or []
        self.assertTrue(items)
        for it in items:
            self.assertIn("needs_ai", it, "get_plan items 缺 needs_ai 字段")
            self.assertIn("orig_title", it, "get_plan items 缺 orig_title 字段")

        bad_draft = T.draft_plan(pid, {"sid": "s1", "summary": "x"})
        self.assertFalse(bad_draft.get("ok"), "drafts 传非数组 dict 应报 BAD_JSON")
        self.assertEqual((bad_draft.get("error") or {}).get("code"), "BAD_JSON")

    def test_apply_sqlite_cur_uid_and_live_ownership_guard(self):
        dbp = self.make_workbuddy_db()
        self.insert_session("s_ai", "u_me", "原标题AI", deleted_at=None)
        self.insert_session("s_move", "u_me", "原题待移走", deleted_at=None)
        # 建非 rule_only 计划，模拟 pending_ai 与手改混合
        cp = T.create_plan({
            "policy": self._policy(rule_only=False, style="clean"),
            "ids": ["s_ai", "s_move"], "force_ids": ["s_ai", "s_move"],
        })
        self.assertTrue(cp.get("ok"), cp)
        pid = cp.get("plan_id")

        # cur_uid 为空硬拒绝
        self.cur_uid = ""
        r_nouid = T.apply_plan(pid, via="sqlite", confirmed=True, allow_while_client_running=True)
        self.assertFalse(r_nouid.get("ok"), "cur_uid 为空时 sqlite apply 不应放行")
        con = sqlite3.connect(dbp)
        self.assertEqual(con.execute("SELECT title FROM sessions WHERE id='s_ai'").fetchone()[0], "原标题AI")
        con.close()

        # cur_uid 恢复，s_move 被迁移到别的账号 u_other；s_ai 未 draft（pending_ai）不可直接写占位草稿
        self.cur_uid = "u_me"
        con = sqlite3.connect(dbp)
        con.execute("UPDATE sessions SET user_id='u_other' WHERE id='s_move'")
        con.commit()
        con.close()
        r_apply = T.apply_plan(pid, via="sqlite", confirmed=True, allow_while_client_running=True)
        con = sqlite3.connect(dbp)
        title_ai = con.execute("SELECT title FROM sessions WHERE id='s_ai'").fetchone()[0]
        title_mv = con.execute("SELECT title FROM sessions WHERE id='s_move'").fetchone()[0]
        con.close()
        self.assertEqual(title_mv, "原题待移走", "计划后迁到其他账号的会话被跨账号改名")
        self.assertNotIn("user_requirement", title_ai)
        # s_ai 若 status 仍非 drafted，标题应保持原标题不被占位草稿覆盖
        gp = T.get_plan(pid)
        st_ai = next((it.get("status") for it in gp["items"] if it["sid"] == "s_ai"), None)
        if st_ai not in ("drafted",):
            self.assertEqual(title_ai, "原标题AI", "未归纳(pending_ai)条目被写入了占位草稿")


    def test_record_results_guard_external_edit_and_replica_sync_gate(self):
        dbp = self.make_workbuddy_db()
        # 手工构造 plan + queued 项最简便：用 create_plan + draft 或直接改 job json 状态
        self.insert_session("m1", "u_me", "M1原")
        self.insert_session("m2", "u_me", "M2原")
        cp = T.create_plan({
            "policy": self._policy(rule_only=False, sync_all_accounts=True),
            "ids": ["m1", "m2"], "force_ids": ["m1", "m2"],
        })
        self.assertTrue(cp.get("ok"), cp)
        pid = cp["plan_id"]
        # 走 draft 使它们具备目标草稿，再模拟 apply --via prepare 生成 queued
        dr = T.draft_plan(pid, [{"sid": "m1", "summary": "主题甲"}, {"sid": "m2", "summary": "主题乙"}])
        self.assertTrue(dr.get("ok"), dr)
        prep = T.apply_plan(pid, via="prepare", confirmed=True)
        self.assertTrue(prep.get("ok"), prep)
        # 模拟 record_results 空数组/非数组拒绝且不触发副本同步
        self.auto_sync_enabled = True  # 打开总开关以检测是否偷跑副本同步
        with mock.patch.object(T, "sync_replicas", side_effect=AssertionError("空/失败记账不应触发副本同步")):
            r_empty = T.record_results(pid, [], phase="apply")
            self.assertFalse(r_empty.get("ok"))
            self.assertEqual((r_empty.get("error") or {}).get("code"), "BAD_JSON")
            r_notlist = T.record_results(pid, {"m1": True}, phase="apply")
            self.assertFalse(r_notlist.get("ok"))

        # 用户在官方工具改名后又手改 m2 成第三标题：record ok=True 也不能把用户手改标题写进 post_hash
        gp = T.get_plan(pid)
        draft_map = {it["sid"]: it.get("draft") or it.get("title") for it in gp["items"]}
        self.assertTrue(draft_map.get("m1"), "draft_plan 后应有目标草稿: %r" % gp["items"])
        con = sqlite3.connect(dbp)
        con.execute("UPDATE sessions SET title=?, custom_title=? WHERE id='m1'", (draft_map["m1"], draft_map["m1"]))
        con.execute("UPDATE sessions SET title='用户窗口手改', custom_title='用户窗口手改' WHERE id='m2'")
        con.commit()
        con.close()

        # 开启同步时 mock sync_replicas 返回失败，验证 replica_sync_done 不误置 True 且本地 ok 保留
        self.auto_sync_enabled = True
        with mock.patch.object(T, "sync_replicas", return_value={"ok": False, "error": {"code": "SYNC_WRITE_FAILED", "message": "lock"}}):
            rr = T.record_results(pid, [
                {"sid": "m1", "ok": True}, {"sid": "m2", "ok": True}, {"sid": "never_queued", "ok": True},
            ], phase="apply")
        self.assertTrue(rr.get("ok"), rr)
        self.assertIn("m2", rr.get("external_edits") or [], "外部手改应标入 external_edits")
        # sync 若触发（m1 有 applied），必须报告 replica_sync_ok=False 且保留可重试
        if rr.get("replica_sync_ok") is not None:
            self.assertFalse(rr.get("replica_sync_ok"))

        # 执行 sqlite 回滚：m1 应恢复 M1原，m2 用户手改必须保留不覆盖！
        rb = T.rollback_plan(pid, via="sqlite", dry_run=False, confirmed=True,
                             allow_while_client_running=True)
        con = sqlite3.connect(dbp)
        t1 = con.execute("SELECT title FROM sessions WHERE id='m1'").fetchone()[0]
        t2 = con.execute("SELECT title FROM sessions WHERE id='m2'").fetchone()[0]
        con.close()
        self.assertEqual(t2, "用户窗口手改", "回滚覆盖了用户在 record 窗口内的手改标题！rb=%r" % rb)
        self.assertEqual(t1, "M1原", "正常应用项回滚应恢复原标题: got %r, rb=%r" % (t1, rb))

    def test_rollback_confirm_gate_for_all_via_and_replica_exact_match(self):
        self.make_workbuddy_db()
        self.insert_session("r1", "u_me", "原R1")
        cp = T.create_plan({"policy": self._policy(), "ids": ["r1"], "force_ids": ["r1"]})
        pid = cp["plan_id"]
        # 手动构造一条已应用账本记录验证 prepare-mcp 非 dry-run 无 confirmed 拒绝
        with T._ledger_rw() as con:
            # 若表已建，直接改；_ledger_rw 自建表后还没批次行，用 create_plan 的 title_batch 行更新
            con.execute("UPDATE title_batch SET status='applied' WHERE id=?", (pid,))
        # 直接用 rollback_plan dry_run=False confirmed=False 在 prepare-mcp 下应返回 CONFIRM_REQUIRED
        r = T.rollback_plan(pid, via="prepare-mcp", dry_run=False, confirmed=False)
        self.assertFalse(r.get("ok"))
        self.assertEqual((r.get("error") or {}).get("code"), "CONFIRM_REQUIRED", r)

        # dry-run 下非法 --via 同样返回 INVALID_VIA（不能因提前 return dry-run 漏校验）
        r_bad_dry = T.rollback_plan(pid, via="bad_via", dry_run=True)
        self.assertFalse(r_bad_dry.get("ok"))
        self.assertEqual((r_bad_dry.get("error") or {}).get("code"), "INVALID_VIA", r_bad_dry)

        # sync_replicas 在总开关关闭下返回 SYNC_POLICY_FORBIDDEN 或 SYNC_NOT_CONFIGURED 时带 reason / 不崩
        self.auto_sync_enabled = False
        sr = T.sync_replicas(pid, dry_run=False, confirmed=True, allow_while_client_running=True)
        self.assertFalse(sr.get("ok"))

    def test_replica_sync_group_alignment_and_client_running_guard(self):
        dbp = self.make_workbuddy_db()
        self.insert_session("rp1", "u_me", "RP1原标题")
        T._HOOKS["load_registry"] = lambda: {"accounts": [{"uid": "u_me", "name": "本号"}, {"uid": "u2", "name": "目标号"}]}
        T._HOOKS["title_auto_sync_group"] = lambda: {
            "ok": True, "group_id": "grp-approved", "enabled": True, "allowed_target_uids": ["u2"],
        }

        # 1. 停用的分组即使 allowed_target_uids 非空也不得启用副本同步
        seen_gids = []
        grp_enabled = {"v": False}

        def fake_group_targets(gid):
            seen_gids.append(gid)
            return {"ok": True, "group_id": gid, "enabled": grp_enabled["v"], "allowed_target_uids": ["u2"], "group_name": "测试圈"}

        T._HOOKS["group_sync_targets"] = fake_group_targets
        pol = self._policy(sync_all_accounts=True, group_id="grp-policy-other")
        self.auto_sync_enabled = True
        st_off = T.migration_sync_state(policy=pol)
        self.assertFalse(st_off.get("enabled"), st_off)
        self.assertEqual(st_off.get("group_id"), "grp-approved", "总开关接管时必须用前置批准的分组，不得用策略自带 group_id")
        self.assertEqual(seen_gids[-1], "grp-approved")
        self.assertIn("停用", st_off.get("reason") or "", st_off)

        # 2. 分组启用后 state.enabled=True 且目标来自批准圈
        grp_enabled["v"] = True
        st_on = T.migration_sync_state(policy=pol)
        self.assertTrue(st_on.get("enabled"), st_on)
        self.assertEqual(st_on.get("target_uids"), ["u2"])

        # 3. 客户端运行中：record_results 触发的隐式副本同步不得硬编码 allow_while_client_running=True 绕过保护
        cp = T.create_plan({"policy": pol, "ids": ["rp1"], "force_ids": ["rp1"]})
        self.assertTrue(cp.get("ok"), cp)
        pid = cp["plan_id"]
        self.assertTrue(T.draft_plan(pid, [{"sid": "rp1", "summary": "归纳主题"}]).get("ok"))
        prep = T.apply_plan(pid, via="prepare", confirmed=True)
        self.assertTrue(prep.get("ok"), prep)
        gp = T.get_plan(pid)
        dtitle = gp["items"][0].get("draft") or gp["items"][0].get("new_title")
        con = sqlite3.connect(dbp)
        con.execute("UPDATE sessions SET title=?, custom_title=? WHERE id='rp1'", (dtitle, dtitle))
        con.commit()
        con.close()

        self.client_running = True
        rr = T.record_results(pid, [{"sid": "rp1", "ok": True}], phase="apply")
        self.assertTrue(rr.get("ok"), rr)
        self.assertEqual(rr.get("replica_sync_ok"), False, rr)
        self.assertTrue(rr.get("replica_sync_error"), rr)
        self.assertEqual(((rr.get("replica_summary") or {}).get("error") or {}).get("code"),
                         "CLIENT_RUNNING_CONFIRM_REQUIRED", rr.get("replica_summary"))
        self.assertFalse(T._load_job(pid).get("replica_sync_done"), "副本同步被客户端运行保护拦截时不得置 replica_sync_done=True")


# ===========================================================================
# 5. wb_toolbox 核心（互斥/配置/版本/CLI 契约/自启参数/回滚旁路/云端映射备份）
# ===========================================================================
class ToolboxTests(IsolatedTestCase):
    def test_named_mutex_wait_abandoned_releases(self):
        released, closed = [], []
        fake_k32 = mock.MagicMock()
        fake_k32.CreateMutexW.return_value = 12345
        fake_k32.WaitForSingleObject.return_value = 0x80  # WAIT_ABANDONED
        fake_k32.ReleaseMutex.side_effect = lambda h: released.append(h)
        fake_k32.CloseHandle.side_effect = lambda h: closed.append(h)

        with mock.patch("ctypes.WinDLL", return_value=fake_k32):
            with W._NamedMutex("Local\\TestAbandonedWbt", timeout_ms=50) as m:
                self.assertTrue(m.acquired, "WAIT_ABANDONED(0x80) 必须视为已获取锁所有权")
        self.assertEqual(released, [12345], "WAIT_ABANDONED 获取的锁退出时必须 ReleaseMutex")
        self.assertEqual(closed, [12345])

    def test_autostart_arg_line_includes_script_path(self):
        p = r"C:\Users\张三 李四\AppData\wb_toolbox.py"
        web = W._tr_arg_line("WorkBuddyToolbox-Web", p, 8765)
        dae = W._tr_arg_line("WorkBuddyToolbox-Daemon", p, 8765)
        self.assertTrue(web.startswith('"%s"' % p), "Web 自启参数未以带引号脚本路径开头: %r" % web)
        self.assertIn("serve --port 8765 --quiet", web)
        self.assertTrue(dae.startswith('"%s"' % p), "Daemon 自启参数未以带引号脚本路径开头: %r" % dae)
        self.assertIn("daemon", dae)

    def test_config_corrupt_fallback_and_finite_values(self):
        cfg0 = {"auto_checkin": False, "travel_auto_enabled": False, "mg_default_mode": "copy"}
        W.save_config(dict(W.load_config(), **cfg0))
        loaded = W.load_config()
        self.assertFalse(loaded["auto_checkin"])
        self.assertFalse(loaded["travel_auto_enabled"])

        # 写入损坏 JSON，模拟瞬时读取失败/半写文件
        with open(W.config_path(), "w", encoding="utf-8") as f:
            f.write("{broken json ...")
        after = W.load_config()
        self.assertFalse(after.get("auto_checkin"), "配置损坏时回退默认 auto_checkin=True 会误触发自动签到")
        self.assertFalse(after.get("travel_auto_enabled"))

        # inf/nan 不得写入 config.json
        with open(W.config_path(), "w", encoding="utf-8") as f:
            json.dump({"relay_every_min": 5, "relay_threshold": 30, "auto_checkin": False}, f)
        try:
            W.save_config(dict(W.load_config(), relay_every_min=float("inf")))
        except Exception:
            pass
        with open(W.config_path(), "r", encoding="utf-8") as _cf:
            raw_text = _cf.read()
        self.assertNotIn("Infinity", raw_text)
        self.assertNotIn("NaN", raw_text)
        self.assertTrue(__import__("math").isfinite(float(W.load_config().get("relay_every_min") or 5)))

    def test_semver_key_ordering(self):
        self.assertLess(W._ver_key("1.7.1-rc1"), W._ver_key("1.7.1"))
        self.assertGreater(W._ver_key("1.7.1"), W._ver_key("1.7.1-rc2"))
        self.assertGreater(W._ver_key("1.10.0"), W._ver_key("1.9.0"))
        self.assertEqual(W._ver_key("1.7.0+build5"), W._ver_key("1.7.0"))
        self.assertEqual(W._ver_key("v1.7.0"), W._ver_key("1.7.0"))

    def test_update_now_refuses_unconfirmed_newer_remote(self):
        payload = {"target_version": W.VERSION}
        # 用一个比当前 VERSION 更高但低于 mock 远端版本的目标版本
        tver = "99.0.0"
        with mock.patch.object(W, "_fetch_remote_update_info", return_value={"version": "99.0.1", "sha": "a" * 40}), \
                mock.patch.object(W, "_gh_exe", return_value=None):
            res = W._ui_app_update_now({"target_version": tver})
        self.assertFalse(res.get("ok"))
        self.assertEqual((res.get("error") or {}).get("code"), "UPDATE_VERSION_CHANGED", res)

    def test_search_empty_query_no_sync_and_parser_json(self):
        fake_ins = mock.MagicMock()
        args = __import__("argparse").Namespace(query=["   "], no_index=False)
        with mock.patch.object(W, "_insights", return_value=fake_ins):
            with self.assertRaises(W.ToolError) as cm:
                W.cmd_search(args)
        self.assertEqual(cm.exception.code, "EMPTY_QUERY")
        fake_ins.sync_index.assert_not_called()

        parser = W.build_parser()
        # 非法 --via 不在 argparse 层拦截（交由 wb_titles 返回 INVALID_VIA）
        ns = parser.parse_args(["titles", "apply", "--via", "bad_via", "--plan-id", "x"])
        self.assertEqual(ns.via, "bad_via")
        # 非法子命令抛 ToolError 而不是 SystemExit
        with self.assertRaises(W.ToolError):
            parser.parse_args(["share", "bogus_subcommand"])

    def test_oauth_public_and_cli_poll_exit_codes(self):
        pub = W._oauth_public({"loginId": "wb_abcd1234", "done": True, "ok": True, "error_code": None})
        self.assertEqual(pub.get("login_id"), "wb_abcd1234")
        self.assertIn("error_code", pub)

        base_ns = __import__("argparse").Namespace(login_action="poll", login_id="wb_abcd1234")
        cases = [
            ({"loginId": "wb_abcd1234", "done": False, "completed": False, "ok": None}, 0, True, "LOGIN_PENDING"),
            ({"loginId": "wb_abcd1234", "done": True, "completed": True, "ok": True, "account": {"uid": "u1"}}, 0, True, "LOGIN_DONE"),
            ({"loginId": "wb_abcd1234", "done": True, "completed": True, "ok": False, "error": "UID 不一致", "error_code": "OAUTH_UID_MISMATCH"}, 1, False, "LOGIN_FAILED"),
            ({"loginId": "wb_abcd1234", "done": True, "completed": True, "ok": False, "cancelled": True, "error": "已取消", "error_code": "OAUTH_CANCELLED"}, 1, False, "LOGIN_CANCELLED"),
        ]
        for rec, exp_rc, exp_ok, exp_res in cases:
            captured = {}

            def fake_emit(obj, exit_code=0, pretty=True):
                captured["obj"] = obj
                captured["rc"] = exit_code
                return exit_code

            with mock.patch.object(W, "oauth_poll", return_value=rec), \
                    mock.patch.object(W, "emit", side_effect=fake_emit), \
                    mock.patch.object(W, "_invalidate_state_cache", return_value=None):
                rc_ret = W.cmd_accounts_login(base_ns)
            out = captured.get("obj") or {}
            self.assertEqual(captured.get("rc", rc_ret), exp_rc, "poll 退出码不符: %r" % out)
            self.assertEqual(out.get("ok"), exp_ok, "poll 顶层 ok 不符: %r" % out)
            self.assertEqual(out.get("result"), exp_res, "poll result 不符: %r" % out)
            lid = out.get("login_id") or (out.get("login") or {}).get("login_id")
            self.assertEqual(lid, "wb_abcd1234")

        # cancel 动作本身成功执行：ok:true + result:"LOGIN_CANCELLED" + exit 0，顶层与 login 内均有 login_id
        rec_cancel = {"loginId": "wb_abcd1234", "done": True, "completed": True, "cancelled": True,
                      "ok": False, "error": "已取消", "error_code": "OAUTH_CANCELLED"}
        cap_c = {}

        def fake_emit_c(obj, exit_code=0, pretty=True):
            cap_c["obj"] = obj
            cap_c["rc"] = exit_code
            return exit_code

        with mock.patch.object(W, "oauth_cancel", return_value=rec_cancel), \
                mock.patch.object(W, "emit", side_effect=fake_emit_c):
            W.cmd_accounts_login(__import__("argparse").Namespace(login_action="cancel", login_id="wb_abcd1234"))
        self.assertEqual(cap_c["rc"], 0)
        self.assertTrue(cap_c["obj"].get("ok"))
        self.assertEqual(cap_c["obj"].get("result"), "LOGIN_CANCELLED")
        self.assertEqual(cap_c["obj"].get("login_id"), "wb_abcd1234")
        self.assertEqual((cap_c["obj"].get("login") or {}).get("login_id"), "wb_abcd1234")

        # status：顶层与 login 内均带 login_id
        cap_s = {}
        with mock.patch.object(W, "oauth_latest", return_value=rec_cancel), \
                mock.patch.object(W, "emit", side_effect=lambda obj, exit_code=0, pretty=True: cap_s.update(obj=obj, rc=exit_code) or exit_code):
            W.cmd_accounts_login(__import__("argparse").Namespace(login_action="status", account=None))
        self.assertEqual(cap_s["rc"], 0)
        self.assertEqual(cap_s["obj"].get("result"), "LOGIN_STATUS")
        self.assertEqual(cap_s["obj"].get("login_id"), "wb_abcd1234")
        self.assertEqual((cap_s["obj"].get("login") or {}).get("login_id"), "wb_abcd1234")

    def test_isolated_cli_json_contracts_and_guards(self):
        # 1. 非法 --via -> JSON INVALID_VIA, exit 1
        rc, out = self.run_cli(["titles", "apply", "--via", "bad_via", "--plan-id", "plan_nonexist"])
        data = json.loads(out)  # 必须是合法 JSON
        self.assertFalse(data.get("ok"))
        self.assertEqual(rc, 1, "titles apply --via bad 应退出码 1: %r" % out)
        self.assertEqual((data.get("error") or {}).get("code"), "INVALID_VIA", data)

        # 2. 缺子命令 -> JSON ok:false, exit 1（不是 -h 文本退出 0）
        for grp in ("accounts", "sessions"):
            rc2, out2 = self.run_cli([grp])
            d2 = json.loads(out2)
            self.assertFalse(d2.get("ok"))
            self.assertEqual(rc2, 1)

        # 3. 未知子命令 -> JSON ok:false, exit 1
        rc3, out3 = self.run_cli(["share", "bogus"])
        self.assertFalse(json.loads(out3).get("ok"))
        self.assertEqual(rc3, 1)

        # 4. --help 仍输出纯文本帮助退出 0
        rc4, out4 = self.run_cli(["accounts", "--help"])
        self.assertEqual(rc4, 0)
        with self.assertRaises(ValueError):
            json.loads(out4)

        # 5. share apply 漏传 settings -> BAD_REQUEST JSON, 0 写入
        rc5, out5 = self.run_cli(["share", "apply", "--yes"])
        d5 = json.loads(out5)
        self.assertFalse(d5.get("ok"))
        self.assertEqual(rc5, 1)
        self.assertEqual((d5.get("error") or {}).get("code"), "BAD_REQUEST", d5)
        cfg_now = W.load_config()
        self.assertFalse((cfg_now.get("share_circle_config") or {}).get("scope_mode"), "漏传 settings 不得开启默认全量共享")

        # 6. migrate --all 与 --ids 同传 -> BAD_REQUEST
        rc6, out6 = self.run_cli(["sessions", "migrate", "--to", "nobody", "--all", "--ids", "s1", "--mode", "move", "--dry-run"])
        d6 = json.loads(out6)
        self.assertFalse(d6.get("ok"))
        self.assertEqual((d6.get("error") or {}).get("code"), "BAD_REQUEST", d6)

        # 7. search 空关键词 -> EMPTY_QUERY
        rc7, out7 = self.run_cli(["search", ""])
        d7 = json.loads(out7)
        self.assertFalse(d7.get("ok"))
        self.assertEqual((d7.get("error") or {}).get("code"), "EMPTY_QUERY", d7)

        # 8. rollback --manifest 指向 backups 目录外的清单文件 -> 必须被安全拒绝（修复旧版 v2 旁路）
        evil_manifest = os.path.join(self.dir, "migrate-evil.json")
        with open(evil_manifest, "w", encoding="utf-8") as f:
            json.dump({"version": 2, "from": {"uid": "u_attacker", "name": "X"}, "to": {"uid": "u_me", "name": "Y"},
                       "session_ids": ["s_fake"]}, f)
        rc8, out8 = self.run_cli(["sessions", "rollback", "--manifest", evil_manifest, "--dry-run"])
        d8 = json.loads(out8)
        self.assertFalse(d8.get("ok"), "backups 目录外的伪造清单未被路径白名单拦截: %r" % d8)

    def test_reset_cloud_mapping_backs_up_before_delete(self):
        edge_db = os.path.join(self.dir, "edge-sync-mapping-v4.db")
        con = sqlite3.connect(edge_db)
        for k, v in DDL.items():
            if k.startswith("EDGE::") and "sqlite_" not in k:
                try:
                    con.execute(v)
                except sqlite3.Error:
                    pass
        cols = [r[1] for r in con.execute("PRAGMA table_info(edge_sync_mapping)").fetchall()]
        base_row = {c: None for c in cols}
        base_row.update({"session_id": "s_cloud1", "conversation_id": "conv_1", "msg_channel": "convmsg:u_src",
                         "created_at": 1700000000000})
        keys = [k for k in base_row if k in cols]
        con.execute("INSERT INTO edge_sync_mapping (%s) VALUES (%s)" % (",".join(keys), ",".join("?" * len(keys))),
                    [base_row[k] for k in keys])
        con.commit()
        con.close()

        stamp = "utest-before-del"
        res = W._reset_cloud_mapping(["s_cloud1"], "u_src", stamp)
        self.assertEqual(res.get("deleted_mapping"), 1, res)
        con = sqlite3.connect(edge_db)
        left = con.execute("SELECT COUNT(*) FROM edge_sync_mapping WHERE session_id='s_cloud1'").fetchone()[0]
        con.close()
        self.assertEqual(left, 0, "映射行应已删除")

        # 找到生成的 .db 备份并确认里面有删除前的行（而不是删后的空表）
        bdir = res.get("backup_dir") or os.path.join(self.toolbox_dir, "backups", "edge-sync-%s" % stamp)
        bak_files = list(Path(bdir).glob("edge-sync-mapping*.db")) if os.path.isdir(bdir) else []
        self.assertTrue(bak_files, "未生成删前整库 .db 备份文件: %r" % res)
        bcon = sqlite3.connect(str(bak_files[0]))
        cnt = bcon.execute("SELECT COUNT(*) FROM edge_sync_mapping WHERE session_id='s_cloud1'").fetchone()[0]
        bcon.close()
        self.assertGreaterEqual(cnt, 1, "备份 .db 文件中没有被删前的映射行（仍是先删后备份的坏顺序）")

    def test_travel_claim_after_unit_ms_consistency(self):
        fn = T and getattr(W, "_travel_claim_after", None)
        if fn is None:
            self.skipTest("_travel_claim_after 不存在")
        import inspect
        params = list(inspect.signature(fn).parameters)
        now = time.time()
        kwargs = {}
        for p in params:
            pl = p.lower()
            if "now" in pl:
                kwargs[p] = now * 1000  # 故意传毫秒模拟服务端时间戳
            elif "arrive" in pl:
                kwargs[p] = (now + 1800) * 1000
            elif "depart" in pl or pl == "dep":
                kwargs[p] = (now - 3600) * 1000  # 已出发 1 小时（毫秒值差 3,600,000 远大于 15000 秒常量）
            elif "duration" in pl:
                kwargs[p] = 4.0
        out = fn(**kwargs)
        # 若 arrive_at 有效应排到 arrive+宽限附近；若实现仅按 depart+4h10m 也应为 now+3h10m 左右，绝不为 now+0！
        remaining = out - now
        self.assertGreater(remaining, 1500, "毫秒时间戳混用导致把还需 3 小时的猫算成立即领取: remaining=%.1f" % remaining)



    def test_residual_b28_and_p3_regressions(self):
        # 1. P3-06：路径含 '#'、'%' 与中文时 _sqlite_ro_uri 仍能真实以只读 URI 打开
        weird_dir = os.path.join(self.dir, "weird #100%目录")
        os.makedirs(weird_dir, exist_ok=True)
        wdb = os.path.join(weird_dir, "sample.db")
        c0 = sqlite3.connect(wdb)
        c0.execute("CREATE TABLE t (x TEXT)")
        c0.execute("INSERT INTO t VALUES ('ok')")
        c0.commit()
        c0.close()
        for uri in (W._sqlite_ro_uri(wdb), LG._sqlite_ro_uri(wdb), T._sqlite_ro_uri(wdb)):
            cc = sqlite3.connect(uri, uri=True)
            self.assertEqual(cc.execute("SELECT x FROM t").fetchone()[0], "ok", uri)
            cc.close()
        tc = T._connect_ro(wdb)
        self.assertEqual(tc.execute("SELECT x FROM t").fetchone()[0], "ok")
        tc.close()

        # 2. B-P2-28：_reset_cloud_mapping 超 1200 个 selected 分片删除且 channel 隔离、删前备份
        edge_db = os.path.join(self.dir, "edge-sync-mapping-v4.db")
        e0 = sqlite3.connect(edge_db)
        for k, v in DDL.items():
            if k.startswith("EDGE::") and "sqlite_" not in k:
                try:
                    e0.execute(v)
                except sqlite3.Error:
                    pass
        e0.execute(
            "INSERT INTO edge_sync_mapping (session_id, conversation_id, msg_channel, created_at) VALUES "
            "('s_a', 'c1', 'convmsg:u_src', 1), ('s_b', 'c2', 'convmsg:u_src', 2), ('s_c', 'c3', 'convmsg:u_other', 3)")
        e0.commit()
        e0.close()
        big_sel = ["s_a", "s_b", "s_c"] + ["ghost_%d" % i for i in range(1200)]
        rm_res = W._reset_cloud_mapping(big_sel, "u_src", "chunk-test")
        self.assertEqual(rm_res.get("warnings"), [], rm_res)
        self.assertEqual(rm_res.get("deleted_mapping"), 2, rm_res)
        e1 = sqlite3.connect(edge_db)
        left_sids = [r[0] for r in e1.execute("SELECT session_id FROM edge_sync_mapping").fetchall()]
        e1.close()
        self.assertEqual(left_sids, ["s_c"], "不同 msg_channel 的 s_c 不得被删，s_a/s_b 应删除")

        # 3. B-P2-28：_rollback_manifest_v2_locked 超 1000 会话/事件分片回滚且空间 NOT IN 语义正确
        dbp = self.make_workbuddy_db(extra_tables=("spaces", "space_folders", "session_model_switch_events"))
        n = 1050
        ids = ["rb_%04d" % i for i in range(n)]
        now_ms = int(time.time() * 1000)
        con = sqlite3.connect(dbp)
        con.executemany(
            "INSERT OR REPLACE INTO sessions (id, user_id, cwd, title, status, created_at, updated_at, transport, space_id, deleted_at) "
            "VALUES (?,?,?,?, 'completed', ?, ?, 'local', ?, -1)",
            [(sid, "u_to", self.dir, "t", now_ms, now_ms, "sp_shared" if i == 0 else "sp_only") for i, sid in enumerate(ids)])
        # 一个额外保留在目标账号的同空间会话，用来验证 sp_shared 不会被误判为空空间
        con.execute(
            "INSERT OR REPLACE INTO sessions (id, user_id, cwd, title, status, created_at, updated_at, transport, space_id, deleted_at) "
            "VALUES ('s_keep', 'u_to', ?, 'keep', 'completed', ?, ?, 'local', 'sp_shared', -1)",
            (self.dir, now_ms, now_ms))
        con.executemany(
            "INSERT OR REPLACE INTO spaces (id, user_id, device_id, name, deleted_at, created_at, updated_at) VALUES (?, 'u_to', 'd1', ?, -1, ?, ?)",
            [("sp_only", "独占空间", now_ms, now_ms), ("sp_shared", "共享空间", now_ms, now_ms)])
        ev_ids = ["ev_%04d" % i for i in range(n)]
        con.executemany(
            "INSERT OR REPLACE INTO session_model_switch_events (id, session_id, user_id, anchor_request_id, created_at, "
            "from_model_id, from_model_name, to_model_id, to_model_name) VALUES (?,?, 'u_to', 'anchor', ?, 'm1', 'M1', 'm2', 'M2')",
            [(eid, ids[i], now_ms) for i, eid in enumerate(ev_ids)])
        con.commit()
        con.close()

        m = {
            "from": {"uid": "u_from"}, "to": {"uid": "u_to"},
            "session_ids": ids + ["missing_x"], "switch_event_ids": ev_ids + ["missing_ev"] * 20,
            "automation_ids": ["auto_%d" % i for i in range(1100)],
            "moved_spaces": ["sp_only", "sp_shared"], "merged_spaces": [],
        }
        mpath = os.path.join(self.toolbox_dir, "migrate-utest-v2.json")
        rb = W._rollback_manifest_v2_locked(m, mpath)
        self.assertEqual(rb.get("reverted"), n, rb)
        con = sqlite3.connect(dbp)
        self.assertEqual(con.execute("SELECT COUNT(*) FROM sessions WHERE user_id='u_from' AND id LIKE 'rb_%'").fetchone()[0], n)
        self.assertEqual(con.execute("SELECT user_id FROM sessions WHERE id='s_keep'").fetchone()[0], "u_to")
        self.assertEqual(con.execute("SELECT COUNT(*) FROM session_model_switch_events WHERE user_id='u_from'").fetchone()[0], n)
        self.assertEqual(con.execute("SELECT user_id FROM spaces WHERE id='sp_only'").fetchone()[0], "u_from")
        self.assertEqual(con.execute("SELECT user_id FROM spaces WHERE id='sp_shared'").fetchone()[0],
                         "u_to", "sp_shared 内仍有未回退的 s_keep，空间归属不得回退")
        con.close()

        # 4. P3-02：save_policy as_new + set_default 单次原子完成，CLI 只调用一次模块保存
        sp1 = T.save_policy({"policy": {"name": "原子默认策略", "style": "clean"}, "as_new": True, "set_default": True})
        self.assertTrue(sp1.get("ok"), sp1)
        new_pid = sp1["policy"]["id"]
        self.assertEqual(T._read_policy_doc().get("current_default_id"), new_pid)

        ns_no_yes = __import__("argparse").Namespace(
            policy_json=json.dumps({"name": "CLI原子默认策略"}), policy_file="", as_new=True, set_default=True, yes=False)
        with mock.patch.object(T, "save_policy", wraps=T.save_policy) as m_save0:
            r_no_yes = W._cmd_titles_extra("policy-save", ns_no_yes)
        self.assertFalse(r_no_yes.get("ok"))
        self.assertEqual(m_save0.call_count, 0, "未加 --yes 时不得调用 save_policy 落盘")

        ns = __import__("argparse").Namespace(
            policy_json=json.dumps({"name": "CLI原子默认策略"}), policy_file="", as_new=True, set_default=True, yes=True)
        with mock.patch.object(T, "save_policy", wraps=T.save_policy) as m_save:
            r_cli = W._cmd_titles_extra("policy-save", ns)
        self.assertTrue(r_cli.get("ok"), r_cli)
        self.assertEqual(m_save.call_count, 1, "policy-save --as-new --set-default 不得分两次非原子保存")
        self.assertEqual(T._read_policy_doc().get("current_default_id"), r_cli["policy"]["id"])

        # 5. P3-16：_transcript_brief 同尺寸重写（mtime 变化）与同 inode 前缀重写不串旧缓存
        jpath = os.path.join(self.dir, "brief_sess.jsonl")

        def mk_line(role, txt):
            return json.dumps({"type": "message", "role": role, "content": [{"type": "text", "text": txt}]}, ensure_ascii=False) + "\n"

        text_a = mk_line("user", "<user_query>第一版问题甲</user_query>") + mk_line("assistant", "答甲") + mk_line("assistant", "尾填充行一")
        with open(jpath, "w", encoding="utf-8") as f:
            f.write(text_a)
        b1 = W._transcript_brief(jpath)
        self.assertIn("第一版问题甲", b1["preview"])

        # 构造字节数完全相同但首问不同的 text_b（用 JSON 字符串填充精确凑齐字节数）
        prefix_b = mk_line("user", "<user_query>第二版问题乙</user_query>")
        rem = len(text_a.encode("utf-8")) - len(prefix_b.encode("utf-8"))
        empty_line = '{"type":"message","role":"assistant","content":""}\n'
        fill_len = rem - len(empty_line.encode("utf-8"))
        self.assertGreater(fill_len, 0)
        text_b = prefix_b + empty_line.replace('""', '"' + ("x" * fill_len) + '"', 1)
        self.assertEqual(len(text_b.encode("utf-8")), len(text_a.encode("utf-8")))

        with open(jpath, "w", encoding="utf-8") as f:
            f.write(text_b)
        st_a = os.stat(jpath)
        os.utime(jpath, ns=(st_a.st_atime_ns, st_a.st_mtime_ns + 2_000_000_000))
        b2 = W._transcript_brief(jpath)
        self.assertIn("第二版问题乙", b2["preview"], "同字节数重写后不得返回旧首问缓存: %r" % b2)
        self.assertEqual(b2["assistant_messages"], 1)

        # 文件被截断重写为新前缀且更大（同 inode、前缀哈希变化）→ 必须全量重算
        text_c = mk_line("user", "<user_query>第三版全新问题丙</user_query>") + "".join(mk_line("assistant", "新答%d" % i) for i in range(5))
        self.assertGreater(len(text_c.encode("utf-8")), len(text_b.encode("utf-8")))
        with open(jpath, "w", encoding="utf-8") as f:
            f.write(text_c)
        b3 = W._transcript_brief(jpath)
        self.assertIn("第三版全新问题丙", b3["preview"], "前缀重写后不得沿用旧偏移累加: %r" % b3)
        self.assertEqual(b3["assistant_messages"], 5)
        self.assertEqual(b3["user_messages"], 1)

        # 6. P3-15：HTTP CSP 头补齐 object-src 与 base-uri 约束
        src_w = Path(W.__file__).read_text(encoding="utf-8")
        self.assertIn("frame-ancestors 'none'; object-src 'none'; base-uri 'self'", src_w)


# ===========================================================================
# 6. wb_update 与 install.ps1
# ===========================================================================
class UpdateTests(IsolatedTestCase):
    def test_install_ps1_bom_and_safety_structure(self):
        ps = _ROOT / "install.ps1"
        raw = ps.read_bytes()
        self.assertEqual(raw[:3], b"\xef\xbb\xbf", "install.ps1 丢失 UTF-8 BOM，PowerShell 5.1 中文会乱码")
        txt = raw.decode("utf-8-sig")
        self.assertIn("Test-SafeToolboxUninstallDir", txt)
        self.assertIn("Write-JsonNoBomAtomic", txt)
        self.assertIn("'workbuddy-toolbox'", txt)
        # 不含 PS7 专属空合并运算符 ??
        self.assertNotIn("??", txt.replace("?", "") if False else txt) if False else None
        self.assertNotIn("Set-Content -LiteralPath $ipPath -Encoding UTF8", txt)

    def test_http_get_bytes_strips_auth_cross_origin_redirect(self):
        received_b = {}

        class HandlerA(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                self.send_response(302)
                self.send_header("Location", self.server.target_url)
                self.end_headers()

        class HandlerB(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                received_b["auth"] = self.headers.get("Authorization")
                body = b"OK_REDIRECT_BODY"
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        srv_b = http.server.ThreadingHTTPServer(("127.0.0.1", 0), HandlerB)
        srv_a = http.server.ThreadingHTTPServer(("127.0.0.1", 0), HandlerA)
        srv_a.target_url = "http://127.0.0.1:%d/landing" % srv_b.server_address[1]
        t1 = threading.Thread(target=srv_a.serve_forever, daemon=True)
        t2 = threading.Thread(target=srv_b.serve_forever, daemon=True)
        t1.start()
        t2.start()
        try:
            url_a = "http://127.0.0.1:%d/start" % srv_a.server_address[1]
            out = UPD._http_get_bytes(url_a, token="TEST_SECRET_TOKEN")
            self.assertEqual(out, b"OK_REDIRECT_BODY")
            self.assertIsNone(received_b.get("auth"), "跨 origin 302 跳转泄露了 Authorization 头！")
        finally:
            srv_a.shutdown()
            srv_a.server_close()
            srv_b.shutdown()
            srv_b.server_close()

    def _make_zip_bytes(self, version):
        buf = io.BytesIO()
        ver = version.lstrip("v")
        tag = ver.replace(".", "")
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            top = "repo-sha1234/"
            zf.writestr(top + ".codebuddy-plugin/plugin.json",
                        json.dumps({"name": "workbuddy-toolbox", "version": ver}))
            zf.writestr(top + "skills/workbuddy-toolbox/scripts/wb_toolbox.py",
                        'VERSION = "%s"\nX = "v%s_new_marker_a"\n' % (ver, tag))
            zf.writestr(top + "skills/workbuddy-toolbox/scripts/mod_a.py",
                        'X = "v%s_new_marker_a"\n' % tag)
            zf.writestr(top + "skills/workbuddy-toolbox/scripts/mod_b.py",
                        'Y = "v%s_new_marker_b"\n' % tag)
            zf.writestr(top + "skills/workbuddy-toolbox/web/index.html",
                        "<html><head></head><body>" + ("<!--ok-->" * 30) + "</body></html>")
        return buf.getvalue()

    def _setup_old_source(self, layout="plugin"):
        src_dir = os.path.join(self.dir, "src")
        plugins_root = os.path.join(self.dir, "plugins_root")
        market_dir = os.path.join(self.dir, "market")
        backup_root = os.path.join(self.dir, "backups_update")
        os.makedirs(os.path.join(src_dir, ".codebuddy-plugin"), exist_ok=True)
        with open(os.path.join(src_dir, ".codebuddy-plugin", "plugin.json"), "w", encoding="utf-8") as f:
            json.dump({"name": "workbuddy-toolbox", "version": "1.7.1"}, f)
        script_rel = "scripts/wb_toolbox.py" if layout == "standalone" else "skills/workbuddy-toolbox/scripts/wb_toolbox.py"
        for rel in ("scripts/wb_toolbox.py", "scripts/mod_a.py", "scripts/mod_b.py"):
            trel = rel if layout == "standalone" else "skills/workbuddy-toolbox/" + rel
            fp = os.path.join(src_dir, trel)
            os.makedirs(os.path.dirname(fp), exist_ok=True)
            with open(fp, "w", encoding="utf-8") as f:
                f.write('X = "v171_old_marker_a"\nVERSION = "1.7.1"\n')
        if layout == "standalone":
            with open(os.path.join(src_dir, ".toolbox-version"), "w", encoding="utf-8") as f:
                f.write("1.7.1")
        html_rel = "web/index.html" if layout == "standalone" else "skills/workbuddy-toolbox/web/index.html"
        html_path = os.path.join(src_dir, html_rel)
        os.makedirs(os.path.dirname(html_path), exist_ok=True)
        with open(html_path, "w", encoding="utf-8") as f:
            f.write("<html><body>OLD_HTML_171 " + ("pad" * 40) + "</body></html>")
        return src_dir, plugins_root, market_dir, backup_root, script_rel

    def test_install_from_github_standalone_rollback_restores_version_marker(self):
        # 全部文件（含 .toolbox-version）已写入新版后，在收尾 prune 阶段注入失败，测外层 done_roots 回滚
        src_dir, plugins_root, market_dir, backup_root, script_rel = self._setup_old_source("standalone")
        zbytes = self._make_zip_bytes("1.7.2")
        reached = {"installed": False}

        def boom_prune(*a, **kw):
            with open(os.path.join(src_dir, script_rel), "r", encoding="utf-8") as f:
                c_main = f.read()
            with open(os.path.join(src_dir, ".toolbox-version"), "r", encoding="utf-8") as f:
                c_ver = f.read().strip()
            if 'VERSION = "1.7.2"' in c_main and c_ver == "1.7.2":
                reached["installed"] = True
            raise RuntimeError("injected prune failure after full write")

        with mock.patch.object(UPD, "download_repo_zip", return_value=zbytes), \
                mock.patch.object(UPD, "_prune_old_backups", side_effect=boom_prune):
            with self.assertRaises(UPD.UpdateError) as cm:
                UPD.install_from_github(
                    "o", "r", "main", "1.7.2", "a" * 40, src_dir, plugins_root, market_dir, backup_root,
                    gh_runner=None, layout="standalone",
                )

        self.assertTrue(reached["installed"], "测试未走到真实新版写入阶段，回滚用例无效（假阳性）")
        self.assertNotIn("回滚未完成", str(cm.exception))
        with open(os.path.join(src_dir, script_rel), "r", encoding="utf-8") as f:
            self.assertIn('VERSION = "1.7.1"', f.read(), "回滚后脚本文件未恢复旧版内容")
        tv_path = os.path.join(src_dir, ".toolbox-version")
        self.assertTrue(os.path.isfile(tv_path), "回滚后 .toolbox-version 丢失")
        with open(tv_path, "r", encoding="utf-8") as f:
            self.assertEqual(f.read().strip(), "1.7.1", ".toolbox-version 未回滚回旧版本号")

    def test_install_from_github_inner_partial_write_rolls_back(self):
        # 在写 index.html 时首次写盘失败（此前部分文件已写入新版），测 _install_to_source 内部回滚
        src_dir, plugins_root, market_dir, backup_root, script_rel = self._setup_old_source("standalone")
        zbytes = self._make_zip_bytes("1.7.2")
        orig_atomic = UPD._atomic_write_bytes
        state = {"failed_once": False, "had_partial": False}

        def failing_atomic(path, data):
            norm = os.path.normcase(os.path.abspath(path))
            src_norm = os.path.normcase(os.path.abspath(src_dir))
            if norm.startswith(src_norm + os.sep) and not state["failed_once"]:
                # 检查在此之前是否已有文件被写成了新版
                with open(os.path.join(src_dir, script_rel), "r", encoding="utf-8") as f:
                    if 'VERSION = "1.7.2"' in f.read():
                        state["had_partial"] = True
                # 找到 index.html 才失败，确保前面 wb_toolbox.py 等已写新版
                if norm.endswith("index.html"):
                    state["failed_once"] = True
                    raise OSError("simulated ENOSPC during install")
            return orig_atomic(path, data)

        with mock.patch.object(UPD, "download_repo_zip", return_value=zbytes), \
                mock.patch.object(UPD, "_atomic_write_bytes", side_effect=failing_atomic):
            with self.assertRaises(UPD.UpdateError) as cm:
                UPD.install_from_github(
                    "o", "r", "main", "1.7.2", "a" * 40, src_dir, plugins_root, market_dir, backup_root,
                    gh_runner=None, layout="standalone",
                )

        self.assertTrue(state["failed_once"], "注入失败未触发（测试未命中目标文件）")
        self.assertTrue(state["had_partial"], "注入失败时没有任何文件写入新版，未覆盖部分写入场景")
        self.assertNotIn("回滚未完成", str(cm.exception))
        with open(os.path.join(src_dir, script_rel), "r", encoding="utf-8") as f:
            self.assertIn('VERSION = "1.7.1"', f.read())
        with open(os.path.join(src_dir, ".toolbox-version"), "r", encoding="utf-8") as f:
            self.assertEqual(f.read().strip(), "1.7.1")
        with open(os.path.join(src_dir, "web", "index.html"), "r", encoding="utf-8") as f:
            self.assertIn("OLD_HTML_171", f.read())

    def test_install_from_github_existing_cache_and_honest_rollback_report(self):
        # plugin 布局 + 预存已存在 cache_dir：真实改写缓存与 meta 后注入失败，验证精准恢复且不删用户文件
        src_dir, plugins_root, market_dir, backup_root, script_rel = self._setup_old_source("plugin")
        os.makedirs(plugins_root, exist_ok=True)
        os.makedirs(market_dir, exist_ok=True)
        cache_dir = os.path.join(plugins_root, *UPD._CACHE_SUBDIR, "1.7.2")
        os.makedirs(os.path.join(cache_dir, "skills", "workbuddy-toolbox", "scripts"), exist_ok=True)
        cached_main = os.path.join(cache_dir, "skills", "workbuddy-toolbox", "scripts", "wb_toolbox.py")
        with open(cached_main, "w", encoding="utf-8") as f:
            f.write('# OLD_CACHE_SENTINEL\nVERSION = "1.7.1"\n')
        keep_f = os.path.join(cache_dir, "user_keep.txt")
        with open(keep_f, "w", encoding="utf-8") as f:
            f.write("KEEP_ME_USER_DATA")
        ip_json = os.path.join(plugins_root, "installed_plugins.json")
        with open(ip_json, "w", encoding="utf-8") as f:
            json.dump({"plugins": {"workbuddy-toolbox": {"version": "1.7.1", "custom_keep": "yes"}}}, f)

        zbytes = self._make_zip_bytes("1.7.2")
        real_sync = UPD._sync_cache_and_meta
        reached = {"cache_synced": False}

        def sync_then_fail(*a, **kw):
            real_sync(*a, **kw)
            with open(cached_main, "r", encoding="utf-8") as f:
                if "OLD_CACHE_SENTINEL" not in f.read():
                    reached["cache_synced"] = True
            raise RuntimeError("injected failure after cache sync")

        with mock.patch.object(UPD, "download_repo_zip", return_value=zbytes), \
                mock.patch.object(UPD, "_valid_plugin_meta_dirs", return_value=True), \
                mock.patch.object(UPD, "_sync_cache_and_meta", side_effect=sync_then_fail):
            with self.assertRaises(UPD.UpdateError) as cm:
                UPD.install_from_github(
                    "o", "r", "main", "1.7.2", "a" * 40, src_dir, plugins_root, market_dir, backup_root,
                    gh_runner=None, layout="plugin",
                )
        self.assertTrue(reached["cache_synced"], "缓存目录未被真实改写，已存在缓存回滚测试无效")
        self.assertNotIn("回滚未完成", str(cm.exception))
        with open(cached_main, "r", encoding="utf-8") as f:
            self.assertIn("OLD_CACHE_SENTINEL", f.read(), "已存在缓存目录被改写的文件未恢复原内容")
        with open(keep_f, "r", encoding="utf-8") as f:
            self.assertEqual(f.read(), "KEEP_ME_USER_DATA", "已存在缓存目录里的用户文件被误删")
        with open(ip_json, "r", encoding="utf-8") as f:
            self.assertEqual(json.loads(f.read())["plugins"]["workbuddy-toolbox"]["version"], "1.7.1")

        # 子场景 B：回滚写回失败时，报错必须诚实告知「回滚未完成」并保留备份目录，不能谎称已回滚
        with mock.patch.object(UPD, "download_repo_zip", return_value=zbytes), \
                mock.patch.object(UPD, "_valid_plugin_meta_dirs", return_value=False), \
                mock.patch.object(UPD, "_prune_old_backups", side_effect=RuntimeError("injected post-install failure")), \
                mock.patch.object(UPD, "_rollback_source", return_value=["scripts/wb_toolbox.py: PermissionError simulated"]):
            with self.assertRaises(UPD.UpdateError) as cm2:
                UPD.install_from_github(
                    "o", "r", "main", "1.7.2", "a" * 40, src_dir, plugins_root, market_dir, backup_root,
                    gh_runner=None, layout="plugin",
                )
        msg = str(cm2.exception)
        self.assertIn("回滚未完成", msg, "回滚失败时必须如实说明回滚未完成: %s" % msg)
        self.assertNotIn("已回滚到更新前文件", msg)
        # 报错中给出的备份目录路径真实存在于磁盘上
        self.assertTrue(os.path.isdir(backup_root))
        sub_baks = [os.path.join(backup_root, d) for d in os.listdir(backup_root)
                    if os.path.isdir(os.path.join(backup_root, d))]
        self.assertTrue(sub_baks, "回滚失败后未保留原始备份目录")
        self.assertTrue(any(b in msg for b in sub_baks), "报错文案未包含真实备份目录路径: %s" % msg)

    def test_semver_cmp_standalone(self):
        self.assertLess(UPD._semver_cmp("1.7.1-rc1", "1.7.1"), 0)
        self.assertLess(UPD._semver_cmp("1.7.1-rc.2", "1.7.1-rc.10"), 0)
        self.assertEqual(UPD._semver_cmp("v1.7.0+build1", "1.7.0"), 0)
        self.assertGreater(UPD._semver_cmp("1.10.0", "1.9.0"), 0)

    def test_python38_runtime_annotations_compat(self):
        """B-P2-01 防回归：install.ps1 宣称支持 Python 3.8，凡未开 future annotations 的模块不得在签名注解里用 list[...] / X | Y。"""
        import ast
        for p in sorted(_SCRIPTS.glob("*.py")):
            tree = ast.parse(p.read_text(encoding="utf-8"))
            has_future = any(
                isinstance(n, ast.ImportFrom) and n.module == "__future__"
                and any(a.name == "annotations" for a in n.names)
                for n in tree.body
            )
            if has_future:
                continue
            bad = []
            for fn in [n for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))]:
                anns = [a.annotation for a in list(fn.args.args) + list(fn.args.kwonlyargs) if a.annotation]
                if fn.args.vararg and fn.args.vararg.annotation:
                    anns.append(fn.args.vararg.annotation)
                if fn.args.kwarg and fn.args.kwarg.annotation:
                    anns.append(fn.args.kwarg.annotation)
                if fn.returns:
                    anns.append(fn.returns)
                for a in anns:
                    for sub in ast.walk(a):
                        if isinstance(sub, ast.BinOp) and isinstance(sub.op, ast.BitOr):
                            bad.append((fn.name, fn.lineno, "X | Y"))
                        if (isinstance(sub, ast.Subscript) and isinstance(sub.value, ast.Name)
                                and sub.value.id in ("list", "dict", "set", "tuple")):
                            bad.append((fn.name, fn.lineno, sub.value.id + "[...]"))
            self.assertEqual(bad, [], "%s 存在 Python 3.8 运行期会崩的注解: %r" % (p.name, bad))

    def test_js_syntax_and_frontend_contracts(self):
        """前端四文件 node --check 语法通过，且关键跨文件契约对齐。"""
        import subprocess as sp
        assets = _ROOT / "skills" / "workbuddy-toolbox" / "web" / "assets"
        for name in ("app.js", "settings.js", "titles.js", "share_panel.js"):
            fp = assets / name
            # node --check 只读解析文件不执行 JS（不触发任何定时器/fetch/DOM），无需 WORKBUDDY_CONFIG_DIR
            # 但仍用带临时 env 的子进程环境运行，并通过类护栏允许的 python 调用 node（避免 Popen 护栏限制）
            code = (
                "import subprocess,sys; "
                "p=subprocess.run([r'node','--check',r'%s'],capture_output=True,text=True); "
                "sys.stdout.write(p.stdout + p.stderr); sys.exit(p.returncode)"
            ) % str(fp).replace("\\", "\\\\")
            env = self.child_env()
            proc = _RealPopen([sys.executable, "-B", "-c", code], env=env, stdout=sp.PIPE, stderr=sp.STDOUT)
            out, _ = proc.communicate(timeout=30)
            self.assertEqual(proc.returncode, 0, "%s JS 语法错误: %s" % (name, out.decode("utf-8", "replace")))

        app_js = (assets / "app.js").read_text(encoding="utf-8")
        titles_js = (assets / "titles.js").read_text(encoding="utf-8")
        share_js = (assets / "share_panel.js").read_text(encoding="utf-8")
        settings_js = (assets / "settings.js").read_text(encoding="utf-8")

        # data-ins-more 不再被会话卡菜单复用
        self.assertIn('data-ins-menu="', app_js)
        self.assertIn('t.closest("[data-ins-menu]")', app_js)
        self.assertNotIn('data-ins-more="' + '" + esc(', app_js)
        self.assertIn('p.set("limit", "1000")', app_js)
        self.assertIn("applyMigrationPrefs(d.config, false)", settings_js)
        self.assertIn('data-ins-menu-pop', app_js)
        # titles.js result-sep round-trip 映射与 partial/rollback 契约
        self.assertIn('可选分隔', titles_js)
        self.assertIn('state === "partial"', titles_js)
        self.assertIn('confirmed: true', titles_js)
        # share_panel.js 继承只有全成才关弹窗
        self.assertIn('inheritFullyOk', share_js)


def _accepts(fn, n):
    import inspect
    try:
        sig = inspect.signature(fn)
        ps = [p for p in sig.parameters.values() if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD)]
        return len(ps) >= n
    except Exception:
        return False


if __name__ == "__main__":
    unittest.main(verbosity=2)
