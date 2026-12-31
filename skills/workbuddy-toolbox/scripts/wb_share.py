# -*- coding: utf-8 -*-
"""WorkBuddy Toolbox v1.6.0 省心共享圈与临时车道（纯标准库，不 import wb_toolbox）。"""
import copy
import datetime
import json
import os
import tempfile
import time
import uuid

VERSION = "1.6.0"

_EXTRAS_KEYS = ("spaces", "memory", "connectors", "automations", "cloud_mapping")
_REASON_LABELS = {
    "capability": "模型/工具不支持当前任务",
    "credits": "想保留前序号额度",
    "temp": "临时使用稍后切回",
}


class ShareError(Exception):
    def __init__(self, code, message=""):
        self.code = code
        self.message = message or str(code)
        super().__init__(self.message)

    def to_dict(self):
        return {"ok": False, "error": {"code": self.code, "message": self.message}}


def _now_iso():
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _uniq_str(seq):
    out = []
    seen = set()
    for v in seq or []:
        if isinstance(v, str) and v and v not in seen:
            seen.add(v)
            out.append(v)
    return out


def _atomic_write_json(path, data):
    folder = os.path.dirname(os.path.abspath(path)) or "."
    if not os.path.isdir(folder):
        os.makedirs(folder, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".tmp_share_", dir=folder)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
            f.flush()
            try:
                os.fsync(f.fileno())
            except OSError:
                pass
        os.replace(tmp, path)
    except Exception:
        try:
            if os.path.isfile(tmp):
                os.remove(tmp)
        except OSError:
            pass
        raise


def _read_json(path, default):
    try:
        if not os.path.isfile(path):
            return copy.deepcopy(default)
        with open(path, "r", encoding="utf-8") as f:
            val = json.load(f)
        return val
    except Exception:
        return copy.deepcopy(default)


def _state_path(toolbox_dir):
    return os.path.join(toolbox_dir, "share-state.json")


def _lane_path(toolbox_dir):
    return os.path.join(toolbox_dir, "session-lane.json")


def _default_state():
    return {
        "dismissed_new_uids": [],
        "last_fill_text": "",
        "last_fill_at": "",
        "last_inherit_text": "",
        "last_fill_ok": None,
        "last_report": "",
        "last_errors": [],
        "last_fill_kind": "",
        "last_copied": 0,
        "last_skipped": 0,
        "last_incomplete": 0,
    }


def _load_state(toolbox_dir):
    raw = _read_json(_state_path(toolbox_dir), {})
    st = _default_state()
    if isinstance(raw, dict):
        st["dismissed_new_uids"] = _uniq_str(raw.get("dismissed_new_uids"))
        for k in ("last_fill_text", "last_fill_at", "last_inherit_text", "last_report", "last_fill_kind"):
            if isinstance(raw.get(k), str):
                st[k] = raw[k]
        if isinstance(raw.get("last_fill_ok"), bool):
            st["last_fill_ok"] = raw["last_fill_ok"]
        if isinstance(raw.get("last_errors"), list):
            st["last_errors"] = [e for e in raw["last_errors"] if isinstance(e, dict)][:200]
        for k in ("last_copied", "last_skipped", "last_incomplete"):
            v = raw.get(k)
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                st[k] = max(0, int(v))
    return st


def _share_log(toolbox_dir, text):
    """向 logs/share.log 追加一行共享圈日志；失败静默忽略，不影响业务。"""
    try:
        log_dir = os.path.join(toolbox_dir, "logs")
        if not os.path.isdir(log_dir):
            os.makedirs(log_dir, exist_ok=True)
        line = str(text or "")
        if len(line) > 2000:
            line = line[:1997] + "..."
        with open(os.path.join(log_dir, "share.log"), "a", encoding="utf-8") as f:
            f.write("%s %s\n" % (_now_iso(), line))
    except Exception:  # noqa: BLE001
        pass


def _save_state(toolbox_dir, st):
    _atomic_write_json(_state_path(toolbox_dir), st)


def _bound_accounts(toolbox_dir):
    raw = _read_json(os.path.join(toolbox_dir, "accounts.json"), {})
    items = []
    if isinstance(raw, dict):
        items = raw.get("accounts") or []
    elif isinstance(raw, list):
        items = raw
    out, seen = [], set()
    for it in items or []:
        if not isinstance(it, dict):
            continue
        uid = it.get("uid")
        if not isinstance(uid, str) or not uid or uid in seen:
            continue
        seen.add(uid)
        name = it.get("name")
        label = name if isinstance(name, str) and name.strip() else uid[:8]
        out.append({"uid": uid, "label": label})
    return out


def _label_map(toolbox_dir):
    return {a["uid"]: a["label"] for a in _bound_accounts(toolbox_dir)}


def _label_of(lmap, uid):
    if not uid:
        return ""
    return lmap.get(uid) or str(uid)[:8]


# ---------------------------------------------------------------------------
# 共享圈配置规范化
# ---------------------------------------------------------------------------

def normalize_circle_config(raw, strict=False):
    if raw is None:
        return None
    if not isinstance(raw, dict):
        if strict:
            raise ShareError("BAD_REQUEST", "共享圈配置格式不正确")
        return None

    # fail-closed：显式传入的枚举/布尔键若存在但值非法，非严格模式返回 None（0 共享），绝不回退成 all/True 扩大共享面。
    if "scope_mode" in raw:
        scope_mode = raw.get("scope_mode")
        if scope_mode == "none":
            return None
        if scope_mode not in ("all", "custom"):
            if strict:
                raise ShareError("BAD_REQUEST", "不支持的共享范围模式 scope_mode")
            return None
    else:
        scope_mode = "all"

    if "content_mode" in raw:
        content_mode = raw.get("content_mode")
        if content_mode not in ("all", "spaces", "manual"):
            if strict:
                raise ShareError("BAD_REQUEST", "不支持的共享内容模式 content_mode")
            return None
    else:
        content_mode = "all"

    bools = {}
    for k, default_v in (("follow_switch", True), ("follow_relay", True), ("keep_both", True)):
        if k in raw:
            v = raw[k]
            if not isinstance(v, bool):
                if strict:
                    raise ShareError("BAD_REQUEST", "开关 %s 必须是布尔值" % k)
                return None
        else:
            v = default_v
        bools[k] = v

    if "account_uids" in raw and raw.get("account_uids") is not None and not isinstance(raw.get("account_uids"), list):
        if strict:
            raise ShareError("BAD_REQUEST", "account_uids 必须是列表")
        return None
    account_uids = _uniq_str(raw.get("account_uids"))
    if not account_uids:
        return None

    if raw.get("pool_owner_uids") is None:
        pool_owner_uids = list(account_uids)
    elif isinstance(raw.get("pool_owner_uids"), list):
        pool_owner_uids = _uniq_str(raw.get("pool_owner_uids"))
    else:
        if strict:
            raise ShareError("BAD_REQUEST", "pool_owner_uids 必须是列表")
        pool_owner_uids = list(account_uids)

    if strict:
        for lk in ("spaces", "session_ids", "known_uids"):
            if raw.get(lk) is not None and not isinstance(raw.get(lk), list):
                raise ShareError("BAD_REQUEST", "%s 必须是列表" % lk)

    spaces = _uniq_str(raw.get("spaces") if isinstance(raw.get("spaces"), list) else [])
    session_ids = _uniq_str(raw.get("session_ids") if isinstance(raw.get("session_ids"), list) else [])
    known_uids = _uniq_str(raw.get("known_uids") if isinstance(raw.get("known_uids"), list) else [])

    if content_mode == "spaces":
        scope_desc = "空间：" + "、".join(spaces) if spaces else "按空间挑选的对话"
    elif content_mode == "manual":
        scope_desc = "手动挑选的对话"
    else:
        scope_desc = "全部本地对话"

    group_id = raw.get("group_id") if isinstance(raw.get("group_id"), str) else ""
    group_name = raw.get("group_name") if isinstance(raw.get("group_name"), str) else ""
    updated_at = raw.get("updated_at") if isinstance(raw.get("updated_at"), str) and raw.get("updated_at") else _now_iso()
    last_fill_report = raw.get("last_fill_report") if isinstance(raw.get("last_fill_report"), str) else ""

    return {
        "account_uids": account_uids,
        "pool_owner_uids": pool_owner_uids,
        "scope_mode": scope_mode,
        "content_mode": content_mode,
        "spaces": spaces,
        "session_ids": session_ids,
        "mode": "copy",
        "follow_switch": bools["follow_switch"],
        "follow_relay": bools["follow_relay"],
        "keep_both": bools["keep_both"],
        "scope_desc": scope_desc,
        "group_id": group_id or "",
        "group_name": group_name or "",
        "known_uids": known_uids,
        "last_fill_report": last_fill_report,
        "updated_at": updated_at,
    }


def _extras_from_config(current_config):
    mg = (current_config or {}).get("mg_extras")
    out = {}
    if isinstance(mg, dict):
        for k in _EXTRAS_KEYS:
            if k in mg and isinstance(mg[k], bool):
                out[k] = mg[k]
    return out


# ---------------------------------------------------------------------------
# 数据集与共享池计算（按逻辑家族 lid 去重，复制新 sid 算已拥有）
# ---------------------------------------------------------------------------

def _load_dataset(lg):
    con_w = con_l = None
    try:
        con_w = lg._open_workbuddy_ro()
        con_l = lg._open_lineage(True)
        return lg._load_local_dataset(con_l, con_w)
    finally:
        for con in (con_l, con_w):
            if con is not None:
                try:
                    con.close()
                except Exception:
                    pass


def _row_space_name(row, space_map):
    sid_space = row.get("space_id")
    if sid_space in (space_map or {}):
        sp = space_map.get(sid_space)
        if isinstance(sp, dict) and sp.get("name"):
            return sp.get("name")
    for k in ("space", "space_name"):
        if isinstance(row.get(k), str) and row.get(k):
            return row.get(k)
    return ""


def _row_has_jsonl(r, lg, cache=None):
    """判断本地会话行是否真有可迁移的 JSONL 转录文件（排除无转录的「未命名对话」空壳行）。"""
    if (r.get("transport") or "local") != "local":
        return True
    sid = r.get("id")
    if not sid:
        return False
    if cache is not None and sid in cache:
        return cache[sid]
    ok = True
    if lg is not None:
        hit = False
        jmap_fn = getattr(lg, "_jsonl_index", None)
        if callable(jmap_fn):
            try:
                p = (jmap_fn() or {}).get(sid)
            except Exception:  # noqa: BLE001
                p = None
            if p and os.path.isfile(p):
                ok, hit = True, True
        if not hit:
            finder = getattr(lg, "_find_jsonl", None)
            if callable(finder):
                try:
                    fp = finder(sid, r.get("cwd"))
                    ok = bool(fp and os.path.isfile(fp))
                except Exception:  # noqa: BLE001
                    ok = False
            else:
                ok = False
    if cache is not None:
        cache[sid] = ok
    return ok


def _build_pool(dataset, content_mode, spaces, session_ids, pool_owner_uids, lg=None):
    rows_local, space_map, lid_by_sid, _by_lid, _prev_map = dataset
    spaces_set = set(spaces or [])
    sess_set = set(session_ids or [])
    owners_set = set(pool_owner_uids or [])
    jsonl_cache = {}

    member_lids = {}
    member_rows = {}
    lid_owner_sids = {}  # lid -> {uid: first_sid}（所有有转录的本地会话，用于精确归属）

    for r in rows_local or []:
        if (r.get("transport") or "local") != "local":
            continue
        sid = r.get("id")
        uid = r.get("user_id")
        if not sid:
            continue
        if not _row_has_jsonl(r, lg, jsonl_cache):
            continue
        lid = lid_by_sid.get(sid) or sid
        if uid:
            member_lids.setdefault(uid, set()).add(lid)
            member_rows.setdefault(uid, []).append(lid)
            per = lid_owner_sids.setdefault(lid, {})
            if uid not in per:
                per[uid] = sid

    pool_map = {}
    order = []
    for r in rows_local or []:
        if (r.get("transport") or "local") != "local":
            continue
        uid = r.get("user_id")
        if uid not in owners_set:
            continue
        sid = r.get("id")
        if not sid:
            continue
        if not _row_has_jsonl(r, lg, jsonl_cache):
            continue
        if content_mode == "spaces":
            if _row_space_name(r, space_map) not in spaces_set:
                continue
        elif content_mode == "manual":
            if sid not in sess_set:
                continue
        lid = lid_by_sid.get(sid) or sid
        if lid not in pool_map:
            title = r.get("custom_title") or r.get("title") or "未命名对话"
            pool_map[lid] = {"lid": lid, "sid": sid, "title": title, "owners": {}}
            order.append(lid)
        item = pool_map[lid]
        item["owners"].setdefault(uid, sid)

    pool_items = [pool_map[lid] for lid in order]
    return pool_items, member_lids, member_rows, lid_owner_sids


def _target_has_lid(lg, target_uid, lid):
    """确认目标账号是否已有该血缘 lid 的存活本地会话（防提交后收尾异常时重复补写）。"""
    if not lid:
        return False
    con_w = con_l = None
    try:
        con_l = lg._open_lineage(True)
        sids = [r[0] for r in con_l.execute(
            "SELECT sid FROM family_alias WHERE logical_id=?", (lid,)
        ).fetchall()]
        if not sids:
            return False
        con_w = lg._open_workbuddy_ro()
        for i in range(0, len(sids), 400):
            chunk = sids[i:i + 400]
            ph = ",".join("?" * len(chunk))
            row = con_w.execute(
                "SELECT 1 FROM sessions WHERE user_id=? AND id IN (%s) AND (deleted_at IS NULL OR deleted_at IN ('', '-1')) LIMIT 1" % ph,
                [target_uid] + chunk,
            ).fetchone()
            if row:
                return True
        return False
    except Exception:  # noqa: BLE001
        return False
    finally:
        for c in (con_w, con_l):
            if c is not None:
                try:
                    c.close()
                except Exception:  # noqa: BLE001
                    pass


def _is_existing_skip_reason(reason):
    s = str(reason or "")
    return ("无需重复" in s or "完全相同" in s or "幂等跳过" in s or "已存在" in s or "已有相同" in s)


def _run_fill_batches(lg, src_sids, target_uid, kind, lid_by_sid=None, title_by_sid=None):
    """执行单个目标账号的补齐批次。

    - strict=False：预检阶段已明确不可执行的单项（如转录缺失、冲突未决）按跳过处理，不拖垮整批。
    - 整批抛异常时：execute_transfer 已回滚（或已提交但收尾失败），降级逐条隔离执行，保证其余健康会话仍能补齐。
    返回 dict：copied、skipped_existing、skipped_precheck、client_restart_hint、errors（真实异常）、
    precheck_incomplete（预检跳过明细）、op_ids。
    """
    res = {
        "copied": 0, "skipped_existing": 0, "skipped_precheck": 0,
        "client_restart_hint": "", "errors": [], "precheck_incomplete": [], "op_ids": [],
    }
    src_sids = _uniq_str(src_sids or [])
    if not src_sids:
        return res

    def _one(ids):
        r = lg.execute_transfer({
            "mode": "copy",
            "ids": ids,
            "to_uid": target_uid,
            "kind": kind,
            "strict": False,
        }) or {}
        res["copied"] += int(r.get("copied") or 0)
        sk_total = int(r.get("skipped") or 0)
        raw_items = [x for x in (r.get("skipped_items") or []) if isinstance(x, dict)]
        if r.get("skipped_precheck") is not None:
            sk_pre = int(r.get("skipped_precheck") or 0)
        elif raw_items:
            sk_pre = sum(1 for x in raw_items if not _is_existing_skip_reason(x.get("reason")))
        else:
            sk_pre = 0
        sk_pre = max(0, min(sk_pre, sk_total))
        res["skipped_existing"] += max(0, sk_total - sk_pre)
        res["skipped_precheck"] += sk_pre
        if sk_pre > 0:
            flagged = [x for x in raw_items if x.get("precheck") is True]
            fallback_non_exist = [
                x for x in raw_items
                if x.get("precheck") is not True and not _is_existing_skip_reason(x.get("reason"))
            ]
            picked, seen_ids = [], set()
            for x in flagged + fallback_non_exist:
                if len(picked) >= sk_pre:
                    break
                if id(x) in seen_ids:
                    continue
                seen_ids.add(id(x))
                picked.append(x)
            for x in picked:
                sid = x.get("src_sid") or ""
                res["precheck_incomplete"].append({
                    "to_uid": target_uid,
                    "src_sid": sid,
                    "title": x.get("title") or (title_by_sid or {}).get(sid) or "",
                    "category": "precheck_skipped",
                    "message": "预检跳过未补齐：" + (str(x.get("reason") or "") or "未满足执行条件"),
                })
            for _ in range(max(0, sk_pre - len(picked))):
                res["precheck_incomplete"].append({
                    "to_uid": target_uid,
                    "src_sid": "",
                    "title": "",
                    "category": "precheck_skipped",
                    "message": "预检跳过未补齐：未满足执行条件（预检共跳过 %d 项）" % sk_pre,
                })
        if r.get("client_restart_hint"):
            res["client_restart_hint"] = r["client_restart_hint"]
        if r.get("op_id"):
            res["op_ids"].append(r["op_id"])

    try:
        _one(src_sids)
    except Exception as batch_exc:  # noqa: BLE001
        fallback_errs = []
        for s in src_sids:
            lid = (lid_by_sid or {}).get(s)
            if lid and _target_has_lid(lg, target_uid, lid):
                res["skipped_existing"] += 1
                continue
            try:
                _one([s])
            except Exception as item_exc:  # noqa: BLE001
                fallback_errs.append({
                    "to_uid": target_uid, "src_sid": s,
                    "title": (title_by_sid or {}).get(s) or "",
                    "category": "exception", "message": str(item_exc),
                })
        if fallback_errs:
            res["errors"].extend(fallback_errs)
        elif not res["errors"] and not res["op_ids"]:
            # 全部条目已在回滚/提交中覆盖或跳过，且无新执行批次记录时兜底报告一次批次异常
            if res["copied"] == 0 and res["skipped_existing"] == 0 and res["skipped_precheck"] == 0:
                res["errors"].append({
                    "to_uid": target_uid, "src_sid": "", "title": "",
                    "category": "exception", "message": str(batch_exc),
                })
    return res


def _format_fill_errors(errors, label_map=None, max_show=2):
    """把 errors 列表压缩成用户能看懂的具体原因摘要（按错误文本去重合并账号标签）。"""
    label_map = label_map or {}
    grouped = {}
    order = []
    for e in errors or []:
        msg = str((e or {}).get("message") or "未知错误").strip()
        tuid = str((e or {}).get("to_uid") or "")
        lbl = label_map.get(tuid) or (tuid[:8] if tuid else "")
        if msg not in grouped:
            grouped[msg] = []
            order.append(msg)
        if lbl and lbl not in grouped[msg]:
            grouped[msg].append(lbl)
    parts = []
    for msg in order[:max(1, int(max_show or 2))]:
        who = "、".join(grouped[msg][:3])
        parts.append(("账号 %s：%s" % (who, msg)) if who else msg)
    if len(order) > max_show:
        parts.append("另有 %d 类错误详情见错误明细" % (len(order) - max_show))
    return "；".join(parts)


def _source_sid_for_item(item, target_uid, pool_owner_uids, lid_owner_sids, prefer_uid=None):
    """选择池内源代表 sid：仅允许 pool_owner_uids 持有的副本，绝不使用圈外账号的副本（含 prefer_uid 指定圈外账号时）。"""
    _ = lid_owner_sids  # 保留参数签名兼容调用方，但源选择严格限定池内 owners
    owners_map = item.get("owners") or {}
    pool_set = set(pool_owner_uids or [])
    if prefer_uid and prefer_uid in pool_set:
        sid = owners_map.get(prefer_uid)
        if sid:
            return sid
    for owner in pool_owner_uids or []:
        if owner == target_uid or owner not in pool_set:
            continue
        sid = owners_map.get(owner)
        if sid:
            return sid
    return None


def _groups_list_safe(lg):
    try:
        raw = lg.groups_list()
    except Exception:
        return []
    if isinstance(raw, dict):
        gs = raw.get("groups")
        return gs if isinstance(gs, list) else []
    return raw if isinstance(raw, list) else []


def _saved_group_result(res, fallback_group):
    if isinstance(res, dict):
        g = res.get("group")
        if isinstance(g, dict):
            return g
        if res.get("group_id"):
            return res
    return fallback_group


def _plan_initial_fill_srcs(account_uids, pool_items, member_lids, lid_owner_sids):
    """纯计算：各目标账号补齐需要的源代表 sid 列表（目标已有 lid 跳过）。apply 与 preview 共用。"""
    out = {}
    for t in account_uids or []:
        t_lids = member_lids.get(t, set())
        src_sids = []
        for it in pool_items:
            if it["lid"] in t_lids:
                continue
            s = _source_sid_for_item(it, t, account_uids, lid_owner_sids)
            if s:
                src_sids.append(s)
        out[t] = src_sids
    return out


def _validate_circle_inputs(settings):
    """preview 与 apply 共用的纯输入校验（0 副作用）；返回 (scope_mode, content_mode, bool_vals, policy)。"""
    settings = settings or {}
    scope_mode = settings.get("scope_mode", "all")
    if scope_mode not in ("all", "custom", "none"):
        raise ShareError("BAD_REQUEST", "不支持的共享范围模式")
    content_mode = settings.get("content_mode", "all")
    if content_mode not in ("all", "spaces", "manual"):
        raise ShareError("BAD_REQUEST", "不支持的共享内容模式")
    bool_vals = {}
    for k, dv in (("follow_switch", True), ("follow_relay", True), ("keep_both", True), ("initial_fill", True)):
        v = settings.get(k, dv)
        if not isinstance(v, bool):
            raise ShareError("BAD_REQUEST", "选项 %s 必须是布尔值" % k)
        bool_vals[k] = v
    policy = settings.get("new_account_policy", "ask")
    if policy not in ("ask", "auto", "none"):
        raise ShareError("BAD_REQUEST", "新绑定账号处理方式不正确")
    return scope_mode, content_mode, bool_vals, policy


def _resolve_setup_account_uids(settings, scope_mode, bound_uids):
    """preview 与 apply 共用的圈成员解析口径。"""
    bound_set = set(bound_uids)
    raw_uids = settings.get("account_uids")
    if scope_mode == "all" and not (isinstance(raw_uids, list) and raw_uids):
        account_uids = list(bound_uids)
    else:
        account_uids = [u for u in _uniq_str(raw_uids if isinstance(raw_uids, list) else []) if u in bound_set]
    return account_uids


def preview_share_setup(settings, toolbox_dir, lg, current_config=None):
    """只读预演：返回去重后的真实共享池规模与各账号缺口/预计新补副本数，不写规则、不复制、不落盘。

    字段口径：missing_total / missing_copies_total 均为各成员缺口份数之和（副本份数口径，前端 settings.js 按此展示「还缺 N 篇」）；
    pending_count 为至少被一个圈内成员缺失的逻辑对话家族数（与 compute_share_status 的 pending_count / missing_total 口径一致）。
    校验规则与 apply_share_setup 完全一致。
    """
    settings = dict(settings or {})
    scope_mode, content_mode, bool_vals, _policy = _validate_circle_inputs(settings)
    initial_fill = bool_vals["initial_fill"]

    if scope_mode == "none":
        return {
            "ok": True,
            "pool_total": 0,
            "scope_desc": "暂不自动共享",
            "initial_fill": initial_fill,
            "missing_total": 0,
            "missing_copies_total": 0,
            "pending_count": 0,
            "planned_copies_total": 0,
            "rows": [],
        }

    bound = _bound_accounts(toolbox_dir)
    bound_uids = [a["uid"] for a in bound]
    label_map = {a["uid"]: a["label"] for a in bound}
    account_uids = _resolve_setup_account_uids(settings, scope_mode, bound_uids)
    if len(account_uids) < 2:
        raise ShareError("BAD_REQUEST", "共享圈至少需要选择 2 个已绑定账号")

    spaces = _uniq_str(settings.get("spaces") if isinstance(settings.get("spaces"), list) else [])
    session_ids = _uniq_str(settings.get("session_ids") if isinstance(settings.get("session_ids"), list) else [])

    dataset = _load_dataset(lg)
    pool_items, member_lids, _member_rows, lid_owner_sids = _build_pool(
        dataset, content_mode, spaces, session_ids, account_uids, lg=lg
    )
    pool_total = len(pool_items)
    pool_lids = set(it["lid"] for it in pool_items)
    plan_srcs = _plan_initial_fill_srcs(account_uids, pool_items, member_lids, lid_owner_sids)

    rows = []
    for uid in account_uids:
        have = len(member_lids.get(uid, set()) & pool_lids)
        planned = len(plan_srcs.get(uid) or [])
        rows.append({
            "uid": uid,
            "label": _label_of(label_map, uid),
            "have": have,
            "target": pool_total,
            "missing": max(0, pool_total - have),
            "planned": planned,
        })

    if content_mode == "spaces":
        scope_desc = ("空间：" + "、".join(spaces)) if spaces else "按空间挑选（未选空间）"
    elif content_mode == "manual":
        scope_desc = "手动挑选对话"
    else:
        scope_desc = "全部本地对话"

    missing_total = sum(r["missing"] for r in rows)
    pending_count = sum(
        1 for it in pool_items
        if any(it["lid"] not in member_lids.get(u, set()) for u in account_uids)
    )
    planned_copies_total = sum(r["planned"] for r in rows) if initial_fill else 0
    return {
        "ok": True,
        "pool_total": pool_total,
        "scope_desc": scope_desc,
        "initial_fill": initial_fill,
        "missing_total": missing_total,
        "missing_copies_total": missing_total,
        "pending_count": pending_count,
        "planned_copies_total": planned_copies_total,
        "rows": rows,
    }


# ---------------------------------------------------------------------------
# 公开共享函数
# ---------------------------------------------------------------------------

def _disable_old_share_group(old_gid, lg):
    """关闭共享圈时同步停用 lineage.db 中旧共享分组（保留成员等其余字段）。

    幂等：group_id 为空或分组已不存在时直接返回 False。读取或保存失败抛 ShareError，
    阻止外层把 config.json 的 share_circle_config 写成 None 而底层分组仍在随迁（fail-closed）。
    """
    if not old_gid:
        return False
    try:
        raw = lg.groups_list()
        gs = raw.get("groups") if isinstance(raw, dict) else raw
        if not isinstance(gs, list):
            raise RuntimeError("groups_list 返回格式异常")
        target = None
        for g in gs:
            if isinstance(g, dict) and g.get("group_id") == old_gid:
                target = g
                break
        if target is None:
            return False
        g_copy = copy.deepcopy(target)
        g_copy["enabled"] = False
        for k in list(g_copy.keys()):
            if k.startswith("trigger_") and isinstance(g_copy[k], bool):
                g_copy[k] = False
        g_copy["trigger_manual"] = False
        g_copy["trigger_relay"] = False
        res = lg.groups_save(g_copy)
        if isinstance(res, dict) and res.get("ok") is False:
            raise RuntimeError(str(res.get("error") or res.get("report") or "groups_save 返回失败"))
        return True
    except ShareError:
        raise
    except Exception as exc:  # noqa: BLE001
        raise ShareError("SHARE_DISABLE_FAILED", "停用原共享分组失败，已保留共享配置未关闭：%s" % exc)


def apply_share_setup(settings, toolbox_dir, lg, current_config, mark_guide_done_version=None):
    settings = dict(settings or {})
    current_config = current_config or {}
    scope_mode, content_mode, bool_vals, policy = _validate_circle_inputs(settings)

    bound = _bound_accounts(toolbox_dir)
    bound_uids = [a["uid"] for a in bound]
    label_map = {a["uid"]: a["label"] for a in bound}

    if scope_mode == "none":
        raw_old_circle = current_config.get("share_circle_config")
        old_gid = raw_old_circle.get("group_id") if isinstance(raw_old_circle, dict) else ""
        if not (isinstance(old_gid, str) and old_gid):
            old_c = normalize_circle_config(raw_old_circle, strict=False)
            old_gid = (old_c or {}).get("group_id") or ""
        disabled_group = _disable_old_share_group(old_gid, lg)
        config_patch = {
            "share_circle_config": None,
            "share_new_account_policy": policy,
            "mg_default_mode": "copy",
        }
        if mark_guide_done_version:
            config_patch["guide_done_version"] = mark_guide_done_version
        report = "已设为暂不自动共享，各账号保持独立；默认采用复制副本方式，原对话始终保留。"
        if disabled_group:
            report = "已停用原共享圈自动随迁并设为暂不自动共享，各账号保持独立；已复制的对话副本保留不撤回。"
        return {
            "ok": True,
            "config_patch": config_patch,
            "circle": None,
            "group": None,
            "report": report,
            "setup": {
                "group_id": "",
                "group_name": "",
                "pool_total": 0,
                "fill": {"copied": 0, "skipped": 0, "errors": [], "batch_ids": []},
            },
        }

    account_uids = _resolve_setup_account_uids(settings, scope_mode, bound_uids)

    if len(account_uids) < 2:
        raise ShareError("BAD_REQUEST", "共享圈至少需要选择 2 个已绑定账号")

    spaces = _uniq_str(settings.get("spaces") if isinstance(settings.get("spaces"), list) else [])
    session_ids = _uniq_str(settings.get("session_ids") if isinstance(settings.get("session_ids"), list) else [])

    old_circle = normalize_circle_config(current_config.get("share_circle_config"), strict=False)
    groups = _groups_list_safe(lg)
    group_map = {g.get("group_id"): g for g in groups if isinstance(g, dict) and g.get("group_id")}
    old_gid = (old_circle or {}).get("group_id") or ""
    reuse_gid = old_gid if old_gid and old_gid in group_map else ""
    old_group = group_map.get(reuse_gid) or {}

    if scope_mode == "all" and len(account_uids) == len(bound_uids) and content_mode == "all":
        group_name = "全账号共享圈"
    elif content_mode in ("spaces", "manual"):
        group_name = "项目精选共享圈"
    else:
        group_name = "%d 号共享圈" % len(account_uids)

    dataset = _load_dataset(lg)
    pool_items, member_lids, _member_rows, lid_owner_sids = _build_pool(
        dataset, content_mode, spaces, session_ids, account_uids, lg=lg
    )

    group_dict = {
        "name": group_name,
        "mode": "copy",
        "target_policy": "to_target",
        "fixed_target_uid": "",
        "allowed_target_uids": list(account_uids),
        "trigger_manual": bool_vals["follow_switch"],
        "trigger_relay": bool_vals["follow_relay"],
        "conflict_policy": "keep_both" if bool_vals["keep_both"] else "pause",
        "cloud_policy": "skip",
        "enabled": True,
        "member_sids": [it["sid"] for it in pool_items],
        "excluded_sids": list(old_group.get("excluded_sids") or []),
        "filter": {
            "space": spaces[0] if (content_mode == "spaces" and len(spaces) == 1) else "",
            "keyword": "",
        },
        "extras": _extras_from_config(current_config),
    }
    if reuse_gid:
        group_dict["group_id"] = reuse_gid

    save_res = lg.groups_save(group_dict)
    saved_group = _saved_group_result(save_res, group_dict)
    saved_gid = saved_group.get("group_id") or reuse_gid or ""

    fill = {"copied": 0, "skipped": 0, "errors": [], "batch_ids": [], "client_restart_hint": ""}
    last_fill_text = ""
    state = _load_state(toolbox_dir)
    if bool_vals["initial_fill"]:
        lid_by_sid = {it["sid"]: it["lid"] for it in pool_items}
        for it in pool_items:
            for ou, osid in (it.get("owners") or {}).items():
                lid_by_sid.setdefault(osid, it["lid"])
        plan_srcs = _plan_initial_fill_srcs(account_uids, pool_items, member_lids, lid_owner_sids)
        for t in account_uids:
            src_sids = plan_srcs.get(t) or []
            if not src_sids:
                continue
            fr = _run_fill_batches(
                lg, src_sids, t, "share_init_fill", lid_by_sid=lid_by_sid
            )
            fill["copied"] += fr["copied"]
            fill["skipped"] += fr["skipped_existing"]
            if fr["client_restart_hint"]:
                fill["client_restart_hint"] = fr["client_restart_hint"]
            fill["batch_ids"].extend(fr["op_ids"])
            fill["errors"].extend(fr["errors"] + fr["precheck_incomplete"])
        last_fill_text = "刚刚（首次自动补齐）" if not fill["errors"] else "刚刚首次补齐（部分未完成）"
        state["last_fill_text"] = last_fill_text
        state["last_fill_at"] = _now_iso()
        state["last_fill_ok"] = not fill["errors"]
        state["last_report"] = (
            "首次补齐完成：新复制 %d 份对话" % fill["copied"]
            if not fill["errors"] else
            "首次补齐部分完成：新复制 %d 份，未完成 %d 项" % (fill["copied"], len(fill["errors"]))
        )
        state["last_errors"] = fill["errors"][:200]
        state["last_fill_kind"] = "auto"
        state["last_copied"] = fill["copied"]
        state["last_skipped"] = fill["skipped"]
        state["last_incomplete"] = len(fill["errors"])
        _save_state(toolbox_dir, state)

    circle = normalize_circle_config({
        "account_uids": account_uids,
        "pool_owner_uids": list(account_uids),
        "scope_mode": scope_mode,
        "content_mode": content_mode,
        "spaces": spaces,
        "session_ids": session_ids,
        "follow_switch": bool_vals["follow_switch"],
        "follow_relay": bool_vals["follow_relay"],
        "keep_both": bool_vals["keep_both"],
        "group_id": saved_gid,
        "group_name": saved_group.get("name") or group_name,
        "known_uids": list(bound_uids),
        "last_fill_report": last_fill_text,
        "updated_at": _now_iso(),
    }, strict=True)

    if bool_vals["initial_fill"]:
        report = "已自动建好共享规则「%s」，并把缺的对话补齐了（共复制 %d 份，跳过 %d 份已有的）" % (
            circle["group_name"], fill["copied"], fill["skipped"]
        )
    else:
        report = "已自动建好共享规则「%s」，圈内对话会在切号或接力时自动复制带上，也可随时一键补齐" % circle["group_name"]
    if fill["errors"]:
        report += "（有 %d 个账号暂未补齐成功，可稍后再试）" % len(fill["errors"])
    if not circle["group_name"]:
        report = report.replace("「」", "「共享圈」")
    _ = label_map

    config_patch = {"share_circle_config": circle, "share_new_account_policy": policy}
    if mark_guide_done_version:
        config_patch["guide_done_version"] = mark_guide_done_version

    return {
        "ok": True,
        "config_patch": config_patch,
        "circle": circle,
        "group": saved_group,
        "report": report,
        "setup": {
            "group_id": saved_gid,
            "group_name": circle["group_name"],
            "pool_total": len(pool_items),
            "fill": fill,
        },
    }


def _last_fill_status_fields(state):
    le = state.get("last_errors")
    return {
        "last_sync_text": state.get("last_fill_text") or "",
        "last_fill_at": state.get("last_fill_at") or "",
        "last_fill_ok": state.get("last_fill_ok") if isinstance(state.get("last_fill_ok"), bool) else None,
        "last_report": state.get("last_report") or "",
        "last_errors": le if isinstance(le, list) else [],
        "last_fill_kind": state.get("last_fill_kind") or "",
    }


def compute_share_status(current_config, toolbox_dir, lg, active_uid=""):
    cfg = current_config or {}
    policy = cfg.get("share_new_account_policy")
    if policy not in ("ask", "auto", "none"):
        policy = "ask"
    state = _load_state(toolbox_dir)
    bound = _bound_accounts(toolbox_dir)
    bound_uids = [a["uid"] for a in bound]
    label_map = {a["uid"]: a["label"] for a in bound}

    circle = normalize_circle_config(cfg.get("share_circle_config"), strict=False)
    if circle is None:
        early = {
            "ok": True,
            "enabled": False,
            "configured": False,
            "circle_name": "",
            "group_id": "",
            "scope_desc": "",
            "mode": "copy",
            "follow_switch": True,
            "follow_relay": True,
            "new_account_policy": policy,
            "pool_total": 0,
            "pending_count": 0,
            "missing_total": 0,
            "missing_copies": 0,
            "avg_pct": 0,
            "rows": [],
            "new_accounts": [],
            "unjoined": [{"uid": u, "label": label_map[u]} for u in bound_uids],
        }
        early.update(_last_fill_status_fields(state))
        return early

    dataset = _load_dataset(lg)
    pool_items, member_lids, member_rows, _lid_owner_sids = _build_pool(
        dataset, circle["content_mode"], circle["spaces"], circle["session_ids"], circle["pool_owner_uids"], lg=lg
    )
    pool_total = len(pool_items)
    pool_lids = set(it["lid"] for it in pool_items)
    members = circle["account_uids"]

    rows = []
    for uid in members:
        m_lids = member_lids.get(uid, set())
        have_lids = m_lids & pool_lids
        have = len(have_lids)
        target = pool_total
        missing_items = [it for it in pool_items if it["lid"] not in have_lids]
        missing = target - have
        non_shared = sum(1 for l in member_rows.get(uid, []) if l not in pool_lids)
        pct = int(round(have * 100.0 / target)) if target else 100
        rows.append({
            "uid": uid,
            "label": _label_of(label_map, uid),
            "have": have,
            "target": target,
            "missing": missing,
            "missing_titles": [it["title"] for it in missing_items[:6]],
            "non_shared": non_shared,
            "pct": pct,
            "is_current": (uid == active_uid),
        })

    pending_count = 0
    for it in pool_items:
        if any(it["lid"] not in member_lids.get(u, set()) for u in members):
            pending_count += 1

    known = set(circle.get("known_uids") or [])
    in_circle = set(members)
    dismissed = set(state.get("dismissed_new_uids") or [])
    new_accounts = [
        {"uid": u, "label": label_map[u]}
        for u in bound_uids
        if policy != "none" and u not in known and u not in in_circle and u not in dismissed
    ]
    unjoined = [{"uid": u, "label": label_map[u]} for u in bound_uids if u not in in_circle]

    avg_pct = int(round(sum(r["pct"] for r in rows) / len(rows))) if rows else 0

    return {
        "ok": True,
        "enabled": True,
        "configured": True,
        "circle_name": circle.get("group_name") or circle.get("group_id") or "共享圈",
        "group_id": circle.get("group_id") or "",
        "scope_desc": circle.get("scope_desc") or "",
        "mode": "copy",
        "follow_switch": circle["follow_switch"],
        "follow_relay": circle["follow_relay"],
        "new_account_policy": policy,
        "pool_total": pool_total,
        "pending_count": pending_count,
        "missing_total": pending_count,
        "missing_copies": sum(r["missing"] for r in rows),
        "avg_pct": avg_pct,
        "rows": rows,
        "new_accounts": new_accounts,
        "unjoined": unjoined,
        **_last_fill_status_fields(state),
    }


def share_fill_now(current_config, toolbox_dir, lg, active_uid="", to_uids=None, pair_from_uid=None, pair_to_uid=None, reason_kind="share_fill"):
    client_restart_hint = ""
    reason_kind = reason_kind or "share_fill"
    fill_kind = "manual" if reason_kind in ("share_fill", "manual") else "auto"
    cfg = current_config or {}
    circle = normalize_circle_config(cfg.get("share_circle_config"), strict=False)
    if circle is None:
        raise ShareError("NO_CIRCLE", "还没有共享圈，请先配置共享范围")

    dataset = _load_dataset(lg)
    pool_items, member_lids, _member_rows, lid_owner_sids = _build_pool(
        dataset, circle["content_mode"], circle["spaces"], circle["session_ids"], circle["pool_owner_uids"], lg=lg
    )
    owners = circle["pool_owner_uids"]

    if pair_from_uid or pair_to_uid:
        if not (pair_from_uid and pair_to_uid):
            raise ShareError("BAD_REQUEST", "pair_from_uid 与 pair_to_uid 需同时指定")
        if pair_to_uid not in circle["account_uids"] or pair_from_uid not in circle["pool_owner_uids"]:
            raise ShareError("BAD_REQUEST", "指定来源/目标账号不在共享圈对应范围内")
        plan = [(pair_to_uid, pair_from_uid)]
    else:
        if to_uids is not None:
            members = set(circle["account_uids"])
            if not isinstance(to_uids, list) or not to_uids:
                raise ShareError("BAD_REQUEST", "to_uids 必须是非空列表；补齐全部成员请省略 to_uids")
            unknown = []
            for u in to_uids:
                if not isinstance(u, str) or u not in members:
                    label = str(u)
                    if label not in unknown:
                        unknown.append(label)
            if unknown:
                raise ShareError("BAD_REQUEST", "以下账号不在共享圈成员内：" + "、".join(unknown[:10]))
            targets = _uniq_str(to_uids)
        else:
            targets = list(circle["account_uids"])
        plan = [(t, None) for t in targets]

    lid_by_sid = {}
    title_by_sid = {}
    for it in pool_items:
        lid_by_sid.setdefault(it["sid"], it["lid"])
        title_by_sid.setdefault(it["sid"], it.get("title") or "")
        for ou, osid in (it.get("owners") or {}).items():
            lid_by_sid.setdefault(osid, it["lid"])
            title_by_sid.setdefault(osid, it.get("title") or "")
    for lsid, per in (lid_owner_sids or {}).items():
        for ou, osid in (per or {}).items():
            lid_by_sid.setdefault(osid, lsid)

    copied, skipped_existing, skipped_precheck = 0, 0, 0
    errors = []
    precheck_incomplete = []
    for t, prefer in plan:
        t_lids = member_lids.get(t, set())
        src_sids = []
        for it in pool_items:
            if it["lid"] in t_lids:
                continue
            if prefer is not None:
                has_src = prefer in (it.get("owners") or {})
                if not has_src:
                    continue
            s = _source_sid_for_item(it, t, owners, lid_owner_sids, prefer_uid=prefer)
            if s:
                src_sids.append(s)
        if not src_sids:
            continue
        fr = _run_fill_batches(
            lg, src_sids, t, reason_kind, lid_by_sid=lid_by_sid, title_by_sid=title_by_sid
        )
        copied += fr["copied"]
        skipped_existing += fr["skipped_existing"]
        skipped_precheck += fr["skipped_precheck"]
        if fr["client_restart_hint"]:
            client_restart_hint = fr["client_restart_hint"]
        errors.extend(fr["errors"])
        precheck_incomplete.extend(fr["precheck_incomplete"])

    label_map = {a["uid"]: a["label"] for a in _bound_accounts(toolbox_dir)}
    for e in errors + precheck_incomplete:
        tuid = str(e.get("to_uid") or "")
        e["account_label"] = label_map.get(tuid) or (tuid[:8] if tuid else "")
        if not e.get("title") and e.get("src_sid"):
            e["title"] = title_by_sid.get(e["src_sid"]) or ""

    all_issues = errors + precheck_incomplete
    incomplete_count = len(all_issues)
    last_fill_ok = (incomplete_count == 0)
    ok = last_fill_ok or (copied > 0)

    if last_fill_ok:
        last_fill_text = "刚刚（手动补齐）" if fill_kind == "manual" else "刚刚（自动补齐）"
    elif copied > 0:
        last_fill_text = "刚刚部分补齐（成功 %d 份，未完成 %d 项）" % (copied, incomplete_count)
    else:
        last_fill_text = "刚刚补齐失败（未完成 %d 项）" % incomplete_count

    err_summary = _format_fill_errors(all_issues, label_map, max_show=4) if all_issues else ""
    skip_part = ("，跳过 %d 份已有的" % skipped_existing) if skipped_existing > 0 else ""
    if copied > 0 and not all_issues:
        report = ("补齐完成：新复制 %d 份对话，跳过 %d 份已有的" % (copied, skipped_existing)) if skipped_existing > 0 else (
            "补齐完成：新复制 %d 份对话，其余均已是最新" % copied
        )
    elif copied == 0 and not all_issues:
        report = "已检查共享范围，当前需要的内容都已在目标账号上（本次新增复制 0 份）"
    elif copied > 0 and all_issues:
        report = "部分补齐：新复制 %d 份%s；未完成 %d 项——%s" % (copied, skip_part, incomplete_count, err_summary)
    else:
        report = "补齐未完成：%s" % err_summary

    state = _load_state(toolbox_dir)
    state["last_fill_text"] = last_fill_text
    state["last_fill_at"] = _now_iso()
    state["last_fill_ok"] = last_fill_ok
    state["last_report"] = report
    state["last_errors"] = all_issues[:200]
    state["last_fill_kind"] = fill_kind
    state["last_copied"] = copied
    state["last_skipped"] = skipped_existing
    state["last_incomplete"] = incomplete_count
    _save_state(toolbox_dir, state)

    issue_brief = " | ".join(
        "%s:%s" % (
            (e.get("account_label") or e.get("to_uid") or "")[:20],
            str(e.get("message") or "")[:200],
        )
        for e in all_issues[:5]
    )
    _share_log(toolbox_dir, (
        "share_fill_now kind=%s reason_kind=%s copied=%d skipped_existing=%d skipped_precheck=%d incomplete=%d issues: %s"
        % (fill_kind, reason_kind, copied, skipped_existing, skipped_precheck, incomplete_count, issue_brief)
    ))

    status = compute_share_status(cfg, toolbox_dir, lg, active_uid=active_uid)
    out = {
        "ok": ok,
        "copied": copied,
        "skipped": skipped_existing + skipped_precheck,
        "skipped_existing": skipped_existing,
        "skipped_precheck": skipped_precheck,
        "incomplete_count": incomplete_count,
        "errors": all_issues,
        "report": report,
        "client_restart_hint": client_restart_hint,
        "status": status,
    }
    if not out["ok"]:
        out["error"] = {
            "code": "SHARE_FILL_FAILED",
            "message": report,
        }
    return out


def share_inherit_apply(current_config, toolbox_dir, lg, target_uids, contribute_own=False, fill_now=True, active_uid=""):
    cfg = current_config or {}
    circle = normalize_circle_config(cfg.get("share_circle_config"), strict=False)
    if circle is None or not circle.get("group_id"):
        raise ShareError("NO_CIRCLE", "还没有共享圈，请先配置共享范围")
    if not isinstance(contribute_own, bool) or not isinstance(fill_now, bool):
        raise ShareError("BAD_REQUEST", "继承开关参数必须是布尔值")

    bound = _bound_accounts(toolbox_dir)
    bound_set = {a["uid"] for a in bound}
    label_map = {a["uid"]: a["label"] for a in bound}
    targets = [u for u in _uniq_str(target_uids if isinstance(target_uids, list) else []) if u in bound_set]
    if not targets:
        raise ShareError("BAD_REQUEST", "请选择要加入共享圈的已绑定账号")

    old_members = circle["account_uids"]
    newly_added = [u for u in targets if u not in set(old_members)]
    new_members = _uniq_str(old_members + targets)
    new_pool_owners = _uniq_str(circle["pool_owner_uids"] + (targets if contribute_own else []))

    gid = circle["group_id"]
    groups = _groups_list_safe(lg)
    old_group = {}
    for g in groups:
        if isinstance(g, dict) and g.get("group_id") == gid:
            old_group = g
            break

    dataset = _load_dataset(lg)
    pool_items, _member_lids, _member_rows, _lid_owner_sids = _build_pool(
        dataset, circle["content_mode"], circle["spaces"], circle["session_ids"], new_pool_owners, lg=lg
    )
    # 与 apply_share_setup 建组口径一致：仅取 _build_pool 过滤后属于池主且命中选择范围的会话，
    # 不把原始 circle.session_ids（可能含圈外账号会话）未过滤并入。
    member_sids = [it["sid"] for it in pool_items]

    group_dict = {
        "group_id": gid,
        "name": old_group.get("name") or circle.get("group_name") or "共享圈",
        "mode": old_group.get("mode") or circle.get("mode") or "copy",
        "target_policy": old_group.get("target_policy") or "to_target",
        "fixed_target_uid": old_group.get("fixed_target_uid") or "",
        "member_sids": member_sids,
        "allowed_target_uids": list(new_members),
        "excluded_sids": list(old_group.get("excluded_sids") or []),
        "filter": old_group.get("filter") or {
            "space": circle["spaces"][0] if (circle["content_mode"] == "spaces" and len(circle["spaces"]) == 1) else "",
            "keyword": "",
        },
        "extras": old_group.get("extras") if isinstance(old_group.get("extras"), dict) else _extras_from_config(cfg),
        "conflict_policy": old_group.get("conflict_policy") or ("keep_both" if circle["keep_both"] else "pause"),
        "trigger_manual": old_group.get("trigger_manual", circle["follow_switch"]),
        "trigger_relay": old_group.get("trigger_relay", circle["follow_relay"]),
        "cloud_policy": old_group.get("cloud_policy") or "skip",
        "enabled": bool(old_group.get("enabled", True)),
    }
    lg.groups_save(group_dict)

    known_uids = _uniq_str(list(circle.get("known_uids") or []) + targets + [a["uid"] for a in bound])
    updated_circle = dict(circle)
    updated_circle.update({
        "account_uids": new_members,
        "pool_owner_uids": new_pool_owners,
        "known_uids": known_uids,
        "updated_at": _now_iso(),
    })
    updated_circle = normalize_circle_config(updated_circle, strict=True)

    merged_cfg = dict(cfg)
    merged_cfg["share_circle_config"] = updated_circle

    copied, skipped, errors, incomplete_count = 0, 0, [], 0
    fr = None
    ok = True
    error_obj = None
    if fill_now:
        fill_to = new_members if contribute_own else targets
        try:
            fr = share_fill_now(
                merged_cfg, toolbox_dir, lg, active_uid=active_uid,
                to_uids=fill_to, reason_kind="share_inherit_fill",
            )
            if not isinstance(fr, dict):
                raise RuntimeError("补齐返回结果格式异常")
        except Exception as exc:  # noqa: BLE001
            fr = {
                "ok": False, "copied": 0, "skipped": 0, "incomplete_count": 1,
                "errors": [{"to_uid": "", "src_sid": "", "title": "", "category": "exception", "message": str(exc)}],
            }
        copied = int(fr.get("copied") or 0)
        skipped = int(fr.get("skipped") or 0)
        errors = [e for e in (fr.get("errors") or []) if isinstance(e, dict)]
        incomplete_count = fr.get("incomplete_count")
        incomplete_count = int(incomplete_count) if isinstance(incomplete_count, (int, float)) and not isinstance(incomplete_count, bool) else len(errors)
        incomplete_count = max(incomplete_count, len(errors))
        # ok 规则与 ui-and-internals.md / share_fill_now 一致：零问题或 copied > 0 为 True；
        # 部分补齐时 ok=True 但 errors 非空且 report 如实写未完成项，前端据 errors 非空保留弹窗并提示。
        ok = (incomplete_count == 0 and not errors) or (copied > 0)

    tlabels = [label_map.get(u) or u[:8] for u in (newly_added or targets)]
    tnames = "、".join("「%s」" % x for x in tlabels)
    if not fill_now:
        report = "已把共享规则同步给 %s（按你的选择暂未立即补齐，可稍后在面板一键补齐）" % tnames
        state_inherit = "刚刚 · 已同步给" + tnames
    elif incomplete_count == 0 and not errors:
        if copied > 0:
            report = "已把共享策略同步给 %s，本次新复制 %d 篇会话副本（跳过 %d 份已有的）" % (tnames, copied, skipped)
        else:
            report = "已把共享策略同步给 %s，圈内共享内容均已是最新（本次新增复制 0 份）" % tnames
        state_inherit = "刚刚 · 已同步给" + tnames
    else:
        err_summary = _format_fill_errors(errors, label_map, max_show=2) or "补齐未全部完成"
        if copied > 0:
            report = "共享策略已同步给 %s，本次已复制 %d 份，仍有 %d 项未完成：%s" % (tnames, copied, incomplete_count, err_summary)
            state_inherit = "刚刚 · 部分同步给" + tnames
        else:
            report = "共享策略已保存给 %s，但对话补齐未完成（复制 0 份，未完成 %d 项）：%s" % (tnames, incomplete_count, err_summary)
            state_inherit = "刚刚 · 补齐未完成"
            ok = False
            error_obj = {"code": "SHARE_FILL_FAILED", "message": report}

    state = _load_state(toolbox_dir)
    state["last_inherit_text"] = state_inherit
    _save_state(toolbox_dir, state)

    status = compute_share_status(merged_cfg, toolbox_dir, lg, active_uid=active_uid)
    out = {
        "ok": ok,
        "config_patch": {"share_circle_config": updated_circle},
        "added_uids": newly_added,
        "added_labels": [label_map.get(u) or u[:8] for u in newly_added],
        "copied": copied,
        "skipped": skipped,
        "errors": errors,
        "incomplete_count": incomplete_count,
        "status": status,
        "report": report,
    }
    if isinstance(fr, dict) and fr.get("client_restart_hint"):
        out["client_restart_hint"] = fr["client_restart_hint"]
    if error_obj is not None:
        out["error"] = error_obj
    return out


def dismiss_new_accounts(uids, toolbox_dir):
    state = _load_state(toolbox_dir)
    state["dismissed_new_uids"] = _uniq_str(list(state.get("dismissed_new_uids") or []) + _uniq_str(uids if isinstance(uids, list) else []))
    _save_state(toolbox_dir, state)
    return {"ok": True}


# ---------------------------------------------------------------------------
# 临时车道（session-lane.json）
# ---------------------------------------------------------------------------

_LANE_KEYS = (
    "active", "anchor_uid", "skipped_uids", "reason", "protect_minutes",
    "started_at", "protect_until", "temp_sids", "origin_next_uid",
    "last_auto_note", "last_note_at",
)


def _default_lane():
    return {
        "active": False,
        "anchor_uid": "",
        "skipped_uids": [],
        "reason": "",
        "protect_minutes": 30,
        "started_at": 0.0,
        "protect_until": 0.0,
        "temp_sids": [],
        "origin_next_uid": "",
        "last_auto_note": "",
        "last_note_at": 0.0,
    }


def _normalize_lane(raw):
    st = _default_lane()
    if not isinstance(raw, dict):
        return st
    st["active"] = bool(raw.get("active", False))
    for k in ("anchor_uid", "reason", "origin_next_uid", "last_auto_note"):
        if isinstance(raw.get(k), str):
            st[k] = raw[k]
    st["skipped_uids"] = _uniq_str(raw.get("skipped_uids") if isinstance(raw.get("skipped_uids"), list) else [])
    st["temp_sids"] = _uniq_str(raw.get("temp_sids") if isinstance(raw.get("temp_sids"), list) else [])
    for k, cast in (("protect_minutes", int), ("started_at", float), ("protect_until", float), ("last_note_at", float)):
        try:
            st[k] = cast(raw.get(k, st[k]))
        except Exception:
            pass
    return st


def lane_load(toolbox_dir, now=None):
    st = _normalize_lane(_read_json(_lane_path(toolbox_dir), {}))
    now_ts = time.time() if now is None else float(now)
    if st["active"] and now_ts >= st["protect_until"]:
        st = _default_lane()
        _atomic_write_json(_lane_path(toolbox_dir), st)
    return st


def lane_compute_next_hop(lane_state, candidates, current_uid, default_next_uid):
    lane_state = lane_state or {}
    cands = [c for c in (candidates or []) if c]
    if not lane_state.get("active"):
        return default_next_uid or (cands[0] if cands else "")

    anchor = lane_state.get("anchor_uid") or ""
    skipped = set(lane_state.get("skipped_uids") or [])
    if anchor in cands:
        idx = cands.index(anchor) + 1
        for c in cands[idx:]:
            if c not in skipped and c != current_uid:
                return c
        return ""

    for c in cands:
        if c not in skipped and c != current_uid:
            return c
    return ""


def lane_public(current_config, toolbox_dir, active_uid="", lg=None, pool_candidates=None, pool_next_uid=""):
    st = lane_load(toolbox_dir)
    lmap = _label_map(toolbox_dir)
    pool_next_uid = pool_next_uid or ""
    if st["active"]:
        next_hop_uid = lane_compute_next_hop(st, pool_candidates or [], active_uid or "", pool_next_uid)
        remaining = max(0, int(round(st["protect_until"] - time.time())))
    else:
        next_hop_uid = pool_next_uid
        remaining = 0

    default_next_label = _label_of(lmap, pool_next_uid) if pool_next_uid else ""
    out = dict(st)
    out.update({
        "anchor_label": _label_of(lmap, st["anchor_uid"]) if st["anchor_uid"] else "",
        "skipped_labels": [_label_of(lmap, u) for u in st["skipped_uids"]],
        "reason_label": _REASON_LABELS.get(st["reason"], "手动切换"),
        "remaining_sec": int(remaining),
        "next_hop_uid": next_hop_uid or "",
        "next_hop_label": _label_of(lmap, next_hop_uid) if next_hop_uid else "",
        "stay_mode": bool(st["active"] and not next_hop_uid),
        "temp_count": len(st["temp_sids"]),
        "default_next_uid": pool_next_uid,
        "default_next_label": default_next_label,
    })
    return out


def lane_activate(toolbox_dir, target_uid, skipped_uids, reason="manual", protect_minutes=30, temp_sids=None, origin_next_uid=""):
    try:
        if isinstance(protect_minutes, bool):
            raise ValueError("bool")
        m = int(float(protect_minutes))
    except Exception:
        m = 30
    m = max(5, min(240, m))
    now_ts = time.time()
    st = _default_lane()
    st.update({
        "active": True,
        "anchor_uid": str(target_uid or ""),
        "skipped_uids": _uniq_str(skipped_uids),
        "reason": str(reason or "manual"),
        "protect_minutes": m,
        "started_at": now_ts,
        "protect_until": now_ts + m * 60,
        "temp_sids": _uniq_str(temp_sids),
        "origin_next_uid": str(origin_next_uid or ""),
    })
    _atomic_write_json(_lane_path(toolbox_dir), st)
    return st


def lane_update_anchor(toolbox_dir, target_uid):
    st = lane_load(toolbox_dir)
    if st["active"]:
        st["anchor_uid"] = str(target_uid or "")
        st["skipped_uids"] = [u for u in st["skipped_uids"] if u != st["anchor_uid"]]
        _atomic_write_json(_lane_path(toolbox_dir), st)
    return st


def lane_return_global(toolbox_dir):
    st = _default_lane()
    _atomic_write_json(_lane_path(toolbox_dir), st)
    return st


def lane_set_protect(toolbox_dir, minutes):
    if isinstance(minutes, bool):
        raise ShareError("BAD_REQUEST", "保护时长必须是 5 到 240 之间的数字")
    try:
        m = float(minutes)
    except Exception:
        raise ShareError("BAD_REQUEST", "保护时长必须是 5 到 240 之间的数字")
    if m < 5 or m > 240:
        raise ShareError("BAD_REQUEST", "保护时长需在 5 到 240 分钟之间")
    m_int = int(m)
    st = lane_load(toolbox_dir)
    st["protect_minutes"] = m_int
    if st["active"]:
        st["protect_until"] = time.time() + m_int * 60
    _atomic_write_json(_lane_path(toolbox_dir), st)
    return st


def lane_check_auto_relay(toolbox_dir, balance, threshold, now=None):
    now_ts = time.time() if now is None else float(now)
    st = lane_load(toolbox_dir, now=now_ts)
    if not st["active"]:
        return {"suppress": False, "active": False, "reason": "", "note_changed": False}

    lmap = _label_map(toolbox_dir)
    label = _label_of(lmap, st["anchor_uid"])
    remain_min = max(1, int(round((st["protect_until"] - now_ts) / 60.0)))

    note_changed = False
    if now_ts - float(st.get("last_note_at") or 0) >= 60:
        hm = datetime.datetime.fromtimestamp(now_ts).strftime("今天 %H:%M")
        st["last_auto_note"] = "%s · 保护期内拦截了低余额自动切换（当前 %s / 阈值 %s），保持当前「%s」不变" % (
            hm, balance, threshold, label
        )
        st["last_note_at"] = now_ts
        _atomic_write_json(_lane_path(toolbox_dir), st)
        note_changed = True

    reason = "临时接管保护期内，自动值守已让位不切号，保持当前「%s」不变（剩余保护约 %d 分钟）" % (label, remain_min)
    return {"suppress": True, "active": True, "reason": reason, "note_changed": note_changed}
