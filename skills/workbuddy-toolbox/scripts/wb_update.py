#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""workbuddy-toolbox 一键更新引擎（纯标准库，严禁 import wb_toolbox）。

由 wb_toolbox 通过参数注入路径与 gh_runner 调用；所有下载与校验均在独立暂存目录完成，
全部通过后才备份并原子覆盖源目录，写盘异常自动回滚。
"""

import base64
import contextlib
import datetime
import hashlib
import io
import json
import os
import py_compile
import re
import shutil
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile


class UpdateError(Exception):
    """一键更新业务异常，带稳定 error.code。"""

    def __init__(self, code, message):
        self.code = code
        self.message = message
        super().__init__(message)

    def to_dict(self):
        return {"ok": False, "error": {"code": self.code, "message": self.message}}


_WHITELIST_EXACT = (
    ".codebuddy-plugin/plugin.json",
    "README.md",
    "LICENSE",
    "install.ps1",
    "agents/session-titler.md",
)
_WHITELIST_PREFIX = "skills/workbuddy-toolbox/"
_PLUGIN_JSON_REL = ".codebuddy-plugin/plugin.json"
_SCRIPTS_REL_DIR = "skills/workbuddy-toolbox/scripts"
_INDEX_HTML_REL = "skills/workbuddy-toolbox/web/index.html"
_CACHE_SUBDIR = ("cache", "workbuddy-plugins-local", "workbuddy-toolbox")
_BACKUP_NAME_RE = re.compile(r"^\d+\.\d+\.\d+_\d{8}_\d{6}(?:_\d+)?$")


def _notify(progress_cb, stage):
    if callable(progress_cb):
        try:
            progress_cb(stage)
        except TypeError:
            try:
                progress_cb(stage, None)
            except Exception:  # noqa: BLE001
                pass
        except Exception:  # noqa: BLE001
            pass


def _is_whitelisted(rel):
    if rel in _WHITELIST_EXACT:
        return True
    if not rel.startswith(_WHITELIST_PREFIX):
        return False
    parts = rel.split("/")
    if "__pycache__" in parts:
        return False
    if rel.endswith(".pyc") or rel.endswith(".pyo"):
        return False
    return True


def _safe_rel_parts(rel):
    if not isinstance(rel, str) or not rel:
        raise UpdateError("UPDATE_VERIFY_FAILED", "远端文件清单包含空路径")
    if rel.startswith("/") or rel.startswith("\\") or "\\" in rel or ":" in rel or "\x00" in rel:
        raise UpdateError("UPDATE_VERIFY_FAILED", "远端文件路径不合法（绝对路径、反斜杠或盘符）：%s" % rel[:200])
    parts = rel.split("/")
    for p in parts:
        if p in ("", ".", ".."):
            raise UpdateError("UPDATE_VERIFY_FAILED", "远端文件路径包含非法目录段（空段/. /..）：%s" % rel[:200])
    return parts


def _safe_join(root, rel):
    parts = _safe_rel_parts(rel)
    root_real = os.path.realpath(os.path.abspath(root))
    target = os.path.realpath(os.path.join(root_real, *parts))
    if target != root_real and not target.startswith(root_real + os.sep):
        raise UpdateError("UPDATE_VERIFY_FAILED", "文件落盘路径超出目标目录：%s" % rel[:200])
    return target


def _utc_iso_z():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _normalize_version_str(v):
    """规范化版本号字符串：去首尾空白并剥离数字前的 v/V 前缀（v1.8.0 -> 1.8.0）。"""
    s = str(v or "").strip()
    return re.sub(r"^[vV](?=\d)", "", s)


def _semver_cmp(a, b):
    """严格 SemVer 比较（兼容可选 v 前缀、缺段补 0）：返回 -1 / 0 / 1。"""
    def _parse(v):
        s = _normalize_version_str(v).split("+", 1)[0]
        core, sep, pre = s.partition("-")
        nums = []
        for part in core.split(".")[:3]:
            m = re.match(r"^\d+", part)
            nums.append(int(m.group(0)) if m else 0)
        while len(nums) < 3:
            nums.append(0)
        pre_parts = pre.split(".") if sep and pre else None
        return tuple(nums), pre_parts

    ca, pa = _parse(a)
    cb, pb = _parse(b)
    if ca != cb:
        return -1 if ca < cb else 1
    if pa is None and pb is None:
        return 0
    if pa is None:
        return 1  # 正式版高于同主版本预发布版
    if pb is None:
        return -1
    for xa, xb in zip(pa, pb):
        if xa == xb:
            continue
        na = re.match(r"^[0-9]+$", xa) is not None
        nb = re.match(r"^[0-9]+$", xb) is not None
        if na and nb:
            return -1 if int(xa) < int(xb) else 1
        if na != nb:
            return -1 if na else 1  # 数字标识符优先级低于非数字
        return -1 if xa < xb else 1
    if len(pa) == len(pb):
        return 0
    return -1 if len(pa) < len(pb) else 1


def _atomic_write_bytes(path, data):
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    tmp = path + ".updtmp-%d" % os.getpid()
    try:
        with open(tmp, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        if os.path.isfile(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def _atomic_write_json(path, obj):
    raw = (json.dumps(obj, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    _atomic_write_bytes(path, raw)


def _read_old_version(src_dir):
    """读取当前安装目录的旧版本号：兼容 plugin（.codebuddy-plugin/plugin.json）与 standalone（scripts/wb_toolbox.py）。"""
    root = os.path.abspath(src_dir)
    pj = os.path.join(root, ".codebuddy-plugin", "plugin.json")
    try:
        with open(pj, "r", encoding="utf-8") as f:
            obj = json.loads(f.read() or "{}")
        ver = str(obj.get("version") or "").strip()
        if ver:
            return re.sub(r"[^0-9A-Za-z._-]", "_", ver)[:64]
    except Exception:  # noqa: BLE001
        pass
    for cand in (os.path.join(root, ".toolbox-version"),
                 os.path.join(root, "scripts", "wb_toolbox.py"),
                 os.path.join(root, _SCRIPTS_REL_DIR, "wb_toolbox.py")):
        try:
            with open(cand, "r", encoding="utf-8", errors="replace") as f:
                txt = f.read(40000)
            m = re.search(r'VERSION\s*=\s*["\']([^"\']+)["\']', txt)
            ver = (m.group(1) if m else txt.strip()).strip()
            if ver and re.match(r"^\d+\.\d+\.\d+", ver):
                return re.sub(r"[^0-9A-Za-z._-]", "_", ver)[:64]
        except Exception:  # noqa: BLE001
            continue
    return "unknown"


def _target_rel(rel, layout="plugin"):
    """把仓库内相对路径映射到目标安装目录内相对路径。

    plugin 布局：仓库原样（.codebuddy-plugin / skills/workbuddy-toolbox/...）。
    standalone 布局：skills/workbuddy-toolbox/* 直接铺在安装根目录下（scripts/ web/ SKILL.md references/）。
    返回 None 表示该文件不写入目标目录（避免把依赖仓库目录结构的 install.ps1 误放进独立工具根目录）。
    """
    if layout != "standalone":
        return rel
    if rel.startswith(_WHITELIST_PREFIX):
        sub = rel[len(_WHITELIST_PREFIX):]
        return sub if sub else None
    if rel == "install.ps1":
        return None
    return rel


def _prune_old_backups(backup_root, keep=5):
    try:
        entries = []
        for name in os.listdir(backup_root):
            full = os.path.join(backup_root, name)
            if _BACKUP_NAME_RE.match(name) and os.path.isdir(full):
                try:
                    mt = os.path.getmtime(full)
                except OSError:
                    mt = 0.0
                entries.append((mt, name, full))
        entries.sort(key=lambda x: (x[0], x[1]), reverse=True)
        root_real = os.path.realpath(os.path.abspath(backup_root))
        for _mt, _name, full in entries[keep:]:
            real = os.path.realpath(full)
            if os.path.dirname(real) == root_real and _BACKUP_NAME_RE.match(os.path.basename(real)):
                shutil.rmtree(real, ignore_errors=True)
    except Exception:  # noqa: BLE001
        pass


def _fetch_tree(owner, repo, ref, gh_runner):
    url_path = "repos/%s/%s/git/trees/%s?recursive=1" % (owner, repo, ref)
    try:
        raw = gh_runner(["api", url_path], timeout=30)
    except UpdateError:
        raise
    except Exception as e:  # noqa: BLE001
        raise UpdateError("UPDATE_DOWNLOAD_FAILED", "获取远端文件清单失败：%s" % e)
    try:
        data = json.loads(raw or "{}")
    except Exception as e:  # noqa: BLE001
        raise UpdateError("UPDATE_DOWNLOAD_FAILED", "远端文件清单 JSON 解析失败：%s" % e)
    if not isinstance(data, dict) or data.get("truncated") is True or not isinstance(data.get("tree"), list):
        raise UpdateError("UPDATE_DOWNLOAD_FAILED", "远端文件清单不完整（truncated 或缺少 tree），已中止更新以免安装半套文件")
    return data["tree"]


def _download_blobs(owner, repo, items, staging_dir, gh_runner, progress_cb):
    total = len(items)
    for idx, (rel, sha) in enumerate(items, 1):
        try:
            raw = gh_runner(["api", "repos/%s/%s/git/blobs/%s" % (owner, repo, sha)], timeout=60)
        except UpdateError:
            raise
        except Exception as e:  # noqa: BLE001
            raise UpdateError("UPDATE_DOWNLOAD_FAILED", "下载文件 %s 失败：%s" % (rel, e))
        try:
            obj = json.loads(raw or "{}")
        except Exception as e:  # noqa: BLE001
            raise UpdateError("UPDATE_DOWNLOAD_FAILED", "文件 %s 的 blob 响应不是合法 JSON：%s" % (rel, e))
        if not isinstance(obj, dict) or not isinstance(obj.get("content"), str):
            raise UpdateError("UPDATE_DOWNLOAD_FAILED", "文件 %s 的 blob 响应缺少 content" % rel)
        enc = str(obj.get("encoding") or "base64").lower()
        if enc != "base64":
            raise UpdateError("UPDATE_VERIFY_FAILED", "文件 %s 的编码格式不受支持（%s）" % (rel, enc))
        b64 = re.sub(r"\s+", "", obj["content"])
        try:
            data = base64.b64decode(b64, validate=False)
        except Exception as e:  # noqa: BLE001
            raise UpdateError("UPDATE_VERIFY_FAILED", "文件 %s 的 base64 解码失败：%s" % (rel, e))
        digest = hashlib.sha1(("blob %d\0" % len(data)).encode("ascii") + data).hexdigest()
        if digest != str(sha).lower():
            raise UpdateError("UPDATE_VERIFY_FAILED", "文件 %s 的 Git SHA-1 校验不一致（内容可能被篡改），已中止更新" % rel)
        dst = _safe_join(staging_dir, rel)
        try:
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            with open(dst, "wb") as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
        except OSError as e:
            raise UpdateError("UPDATE_DOWNLOAD_FAILED", "写入暂存目录失败（%s）：%s" % (rel, e))
        if idx % 20 == 0 or idx == total:
            _notify(progress_cb, "download:%d/%d" % (idx, total))


def _verify_staging(staging_dir, target_version, tmp_root):
    pj_path = _safe_join(staging_dir, _PLUGIN_JSON_REL)
    if not os.path.isfile(pj_path):
        raise UpdateError("UPDATE_VERIFY_FAILED", "下载结果缺少 .codebuddy-plugin/plugin.json")
    try:
        with open(pj_path, "r", encoding="utf-8") as f:
            pj = json.loads(f.read() or "{}")
    except Exception as e:  # noqa: BLE001
        raise UpdateError("UPDATE_VERIFY_FAILED", "下载的 plugin.json 解析失败：%s" % e)
    got_ver = _normalize_version_str(pj.get("version"))
    target_version = _normalize_version_str(target_version)
    if got_ver != target_version:
        raise UpdateError(
            "UPDATE_VERIFY_FAILED",
            "下载包的 plugin.json 版本（%s）与目标版本（%s）不一致，已中止更新" % (got_ver or "空", target_version),
        )
    scripts_dir = os.path.join(staging_dir, *_SCRIPTS_REL_DIR.split("/"))
    main_py = os.path.join(scripts_dir, "wb_toolbox.py")
    if not os.path.isfile(main_py):
        raise UpdateError("UPDATE_VERIFY_FAILED", "下载包缺少 scripts/wb_toolbox.py")
    pyc_dir = os.path.join(tmp_root, "pyc")
    os.makedirs(pyc_dir, exist_ok=True)
    for fname in ("wb_toolbox.py", "wb_share.py", "wb_lineage.py", "wb_update.py", "wb_insights.py"):
        fp = os.path.join(scripts_dir, fname)
        if os.path.isfile(fp):
            try:
                py_compile.compile(fp, cfile=os.path.join(pyc_dir, fname + ".pyc"), doraise=True)
            except Exception as e:  # noqa: BLE001
                raise UpdateError("UPDATE_VERIFY_FAILED", "脚本 %s 编译检查未通过：%s" % (fname, e))
    index_html = _safe_join(staging_dir, _INDEX_HTML_REL)
    if not os.path.isfile(index_html) or os.path.getsize(index_html) <= 100:
        raise UpdateError("UPDATE_VERIFY_FAILED", "下载包的 web/index.html 缺失或内容异常（过小）")


def _backup_existing(src_dir, staged_files, backup_root, old_version, target_version, layout="plugin",
                     extra_target_rels=None, files_subdir="source_files"):
    base_name = "%s_%s" % (old_version, datetime.datetime.now().strftime("%Y%m%d_%H%M%S"))
    backup_dir = os.path.join(os.path.abspath(backup_root), base_name)
    n = 0
    while os.path.exists(backup_dir):
        n += 1
        backup_dir = os.path.join(os.path.abspath(backup_root), "%s_%d" % (base_name, n))
    files_root = os.path.join(backup_dir, files_subdir)
    os.makedirs(files_root, exist_ok=True)
    backed = {}
    trels = []
    seen = set()
    for rel in staged_files:
        trel = _target_rel(rel, layout)
        if trel and trel not in seen:
            seen.add(trel)
            trels.append(trel)
    for trel in extra_target_rels or ():
        if trel and trel not in seen:
            seen.add(trel)
            trels.append(trel)
    for trel in trels:
        dst = _safe_join(src_dir, trel)
        if os.path.isfile(dst):
            bpath = _safe_join(files_root, trel)
            os.makedirs(os.path.dirname(bpath), exist_ok=True)
            shutil.copy2(dst, bpath)
            backed[trel] = bpath
    manifest = {
        "old_version": old_version,
        "new_version": target_version,
        "layout": layout,
        "created_at": _utc_iso_z(),
        "files": sorted(backed.keys()),
    }
    _atomic_write_json(os.path.join(backup_dir, "manifest.json"), manifest)
    return backup_dir, backed


def _backup_paths_for_rollback(root_dir, trels, backup_dir, subdir="extra_files"):
    """备份 root_dir 下指定相对路径（存在的复制到备份目录，不存在的记 None 供回滚删除新建文件）。

    返回 [(dst_abs, backup_abs_or_None), ...]，用于回滚 root_dir 之外或已存在缓存目录内的覆盖文件。
    """
    items = []
    seen = set()
    for trel in trels:
        if not trel or trel in seen:
            continue
        seen.add(trel)
        dst = _safe_join(root_dir, trel)
        bpath = None
        if os.path.isfile(dst):
            bpath = _safe_join(os.path.join(os.path.abspath(backup_dir), subdir), trel)
            os.makedirs(os.path.dirname(bpath), exist_ok=True)
            shutil.copy2(dst, bpath)
        items.append((dst, bpath))
    return items


def _rollback_extra_paths(items):
    """按 [(dst_abs, bpath_or_None), ...] 回滚文件，返回失败明细列表（空列表表示全部恢复成功）。"""
    failures = []
    for dst, bpath in reversed(list(items or ())):
        try:
            if bpath:
                with open(bpath, "rb") as bf:
                    data = bf.read()
                _atomic_write_bytes(dst, data)
            elif os.path.isfile(dst):
                os.remove(dst)
        except Exception as e:  # noqa: BLE001
            failures.append("%s: %s" % (dst, short_err(e)))
    return failures


def _rollback_source(src_dir, applied, backed, extra_backups=None):
    """原子恢复已应用文件到更新前内容；返回回滚失败明细列表（不静默吞错）。"""
    failures = []
    seen_trel = set()
    for item in reversed(applied):
        trel = item[1] if isinstance(item, (tuple, list)) else item
        if trel in seen_trel:
            continue
        seen_trel.add(trel)
        try:
            dst = _safe_join(src_dir, trel)
            if trel in backed:
                with open(backed[trel], "rb") as bf:
                    data = bf.read()
                _atomic_write_bytes(dst, data)
            elif os.path.isfile(dst):
                os.remove(dst)
        except Exception as e:  # noqa: BLE001
            failures.append("%s: %s" % (trel, short_err(e)))
    failures.extend(_rollback_extra_paths(extra_backups))
    return failures


def _format_rollback_failure_msg(orig_err, failures, backup_dirs):
    dirs = [os.path.abspath(d) for d in backup_dirs if d] or ["（见备份根目录）"]
    preview = "；".join(failures[:3])
    return (
        "更新失败（%s），且部分文件回滚未完成（共 %d 项失败，前 %d 项：%s）。"
        "原始备份保存在 %s，请从该备份手动恢复或重新执行更新"
        % (short_err(orig_err), len(failures), min(3, len(failures)), preview, "、".join(dirs))
    )


def _clear_scripts_pycache(root, layout="plugin"):
    rel_scripts = "scripts" if layout == "standalone" else _SCRIPTS_REL_DIR
    pyc = os.path.join(os.path.abspath(root), *rel_scripts.split("/"), "__pycache__")
    real_root = os.path.realpath(os.path.abspath(root))
    real_pyc = os.path.realpath(pyc)
    if os.path.basename(real_pyc) == "__pycache__" and real_pyc.startswith(real_root + os.sep):
        shutil.rmtree(real_pyc, ignore_errors=True)


def _install_to_source(src_dir, staged_files, staging_dir, backed, layout="plugin", backup_dir=None):
    applied = []
    try:
        for rel in staged_files:
            trel = _target_rel(rel, layout)
            if not trel:
                continue
            dst = _safe_join(src_dir, trel)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            with open(_safe_join(staging_dir, rel), "rb") as f:
                data = f.read()
            _atomic_write_bytes(dst, data)
            applied.append((rel, trel))
        if layout == "standalone":
            ver_rel = ".toolbox-version"
            _atomic_write_bytes(os.path.join(os.path.abspath(src_dir), ver_rel),
                                (_normalize_version_str(_read_staged_version(staging_dir)) + "\n").encode("utf-8"))
            applied.append((ver_rel, ver_rel))
        _clear_scripts_pycache(src_dir, layout)
    except Exception as e:  # noqa: BLE001
        failures = _rollback_source(src_dir, applied, backed)
        bdirs = [backup_dir] if backup_dir else []
        err = UpdateError(
            "UPDATE_WRITE_FAILED",
            _format_rollback_failure_msg(e, failures, bdirs)
            if failures else "写入插件源目录失败，已回滚到更新前文件：%s" % e,
        )
        err.rollback_failures = failures
        err.rollback_backup_dirs = bdirs
        err.orig_cause = e
        raise err
    return applied


def _read_staged_version(staging_dir):
    with open(_safe_join(staging_dir, _PLUGIN_JSON_REL), "r", encoding="utf-8") as f:
        return str((json.loads(f.read() or "{}")).get("version") or "").strip()


def _sync_cache_and_meta(src_dir, cache_dir, staged_files, staging_dir, plugins_root, marketplace_dir, new_version):
    if not os.path.isdir(cache_dir):
        os.makedirs(cache_dir, exist_ok=True)
        shutil.copytree(
            src_dir, cache_dir, dirs_exist_ok=True,
            ignore=shutil.ignore_patterns(".git", "__pycache__", "*.pyc", "*.pyo", "docs", "prototype",
                                          ".workbuddy", "update-tmp*", "*.updtmp-*"),
        )
    for rel in staged_files:
        dst = _safe_join(cache_dir, rel)
        with open(_safe_join(staging_dir, rel), "rb") as f:
            data = f.read()
        _atomic_write_bytes(dst, data)

    if plugins_root:
        ip_path = os.path.join(os.path.abspath(plugins_root), "installed_plugins.json")
        if os.path.isfile(ip_path):
            try:
                with open(ip_path, "r", encoding="utf-8") as f:
                    ip = json.loads(f.read() or "{}")
            except Exception as e:  # noqa: BLE001
                raise UpdateError("UPDATE_WRITE_FAILED", "读取 installed_plugins.json 失败：%s" % e)
            plugins = ip.get("plugins") if isinstance(ip.get("plugins"), dict) else {}
            val = plugins.get("workbuddy-toolbox@workbuddy-plugins-local")
            if isinstance(val, list):
                entries = val
            elif isinstance(val, dict):
                entries = [val]
            else:
                entries = []
            for entry in entries:
                if isinstance(entry, dict):
                    entry["version"] = new_version
                    entry["installPath"] = os.path.abspath(cache_dir)
                    entry["lastUpdated"] = _utc_iso_z()
            _atomic_write_json(ip_path, ip)

    if marketplace_dir:
        mk_path = os.path.join(os.path.abspath(marketplace_dir), ".codebuddy-plugin", "marketplace.json")
        if os.path.isfile(mk_path):
            try:
                with open(mk_path, "r", encoding="utf-8") as f:
                    mk = json.loads(f.read() or "{}")
            except Exception as e:  # noqa: BLE001
                raise UpdateError("UPDATE_WRITE_FAILED", "读取 marketplace.json 失败：%s" % e)
            plist = mk.get("plugins")
            if isinstance(plist, list):
                for item in plist:
                    if isinstance(item, dict) and item.get("name") == "workbuddy-toolbox":
                        item["version"] = new_version
            _atomic_write_json(mk_path, mk)


_ZIP_MAX_BYTES = 80 * 1024 * 1024
_ZIP_UNPACKED_MAX_BYTES = 240 * 1024 * 1024


def _url_origin(url):
    parts = urllib.parse.urlsplit(url)
    scheme = (parts.scheme or "").lower()
    port = parts.port or (443 if scheme == "https" else 80 if scheme == "http" else None)
    return (scheme, (parts.hostname or "").lower(), port)


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """跨源重定向时剥离 Authorization / Proxy-Authorization，避免令牌泄露给跳转目标。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new_req is None:
            return None
        if _url_origin(req.get_full_url()) != _url_origin(newurl):
            for hdrs in (new_req.headers, new_req.unredirected_hdrs):
                for k in list(hdrs.keys()):
                    if k.lower() in ("authorization", "proxy-authorization"):
                        del hdrs[k]
            for k in list(new_req.headers.keys()):
                if k.lower() in ("authorization", "proxy-authorization"):
                    new_req.remove_header(k)
        return new_req


def _http_get_bytes(url, token=None, max_bytes=_ZIP_MAX_BYTES, timeout=45):
    """直连优先（绕过失效本机代理），网络层失败时回退系统默认代理；HTTP 4xx 直接抛出。"""
    headers = {"User-Agent": "workbuddy-toolbox-updater"}
    if token:
        headers["Authorization"] = "Bearer " + token
    last_exc = None
    openers = ((urllib.request.build_opener(urllib.request.ProxyHandler({}), _SafeRedirectHandler()),
                min(timeout, 18)),
               (urllib.request.build_opener(_SafeRedirectHandler()), timeout))
    for opener, tout in openers:
        try:
            req = urllib.request.Request(url, headers=headers)
            with opener.open(req, timeout=tout) as resp:
                chunks = []
                total = 0
                while True:
                    chunk = resp.read(1024 * 256)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > max_bytes:
                        raise UpdateError("UPDATE_DOWNLOAD_FAILED", "更新压缩包体积超出上限，已中止下载")
                    chunks.append(chunk)
                return b"".join(chunks)
        except urllib.error.HTTPError:
            raise
        except UpdateError:
            raise
        except Exception as e:  # noqa: BLE001
            last_exc = e
            continue
    raise last_exc if last_exc is not None else RuntimeError("网络请求失败")


def download_repo_zip(owner, repo, ref, token=None, max_bytes=_ZIP_MAX_BYTES):
    """无需 gh 的整包 zip 下载。

    匿名（无 GitHub 账号）时优先 codeload（不占 api.github.com 每小时 60 次匿名限额），再试匿名 zipball；
    有 Token 时优先带 Token 的 zipball（支持私有仓库/避免限额），失败再回退匿名 codeload。
    任一地址返回 401/403/404 都继续尝试剩余地址，不提前中断。
    """
    codeload_url = "https://codeload.github.com/%s/%s/zip/%s" % (owner, repo, ref)
    zipball_url = "https://api.github.com/repos/%s/%s/zipball/%s" % (owner, repo, ref)
    urls = [(zipball_url, token), (codeload_url, None)] if token else [(codeload_url, None), (zipball_url, None)]
    last_err = None
    for url, tok in urls:
        try:
            return _http_get_bytes(url, token=tok, max_bytes=max_bytes, timeout=50)
        except UpdateError:
            raise
        except Exception as e:  # noqa: BLE001
            last_err = e
            continue
    detail = ("HTTP %d" % last_err.code) if isinstance(last_err, urllib.error.HTTPError) else short_err(last_err)
    raise UpdateError(
        "UPDATE_DOWNLOAD_FAILED",
        "从 GitHub 下载更新压缩包失败（%s）。公开仓库无需 GitHub 账号即可更新，请检查网络或代理后重试；若仓库已改为私有，请登录 GitHub CLI 或配置 GH_TOKEN。" % detail,
    )


def short_err(e):
    return (str(e) or type(e).__name__)[:140]


def _extract_zip_to_staging(zip_bytes, staging_dir):
    """把 GitHub zip 包中白名单文件解到 staging_dir，复用路径安全与白名单规则。返回 staged_files。"""
    seen = {}
    try:
        zf = zipfile.ZipFile(io.BytesIO(zip_bytes))
    except Exception as e:  # noqa: BLE001
        raise UpdateError("UPDATE_VERIFY_FAILED", "下载的更新压缩包损坏或不是有效 zip：%s" % short_err(e))
    try:
        infos = [info for info in zf.infolist() if not info.is_dir()]
        if not infos:
            raise UpdateError("UPDATE_VERIFY_FAILED", "下载的更新压缩包为空")
        roots = set()
        for info in infos:
            first = str(info.filename or "").split("/", 1)[0]
            roots.add(first)
        prefix = (roots.pop() + "/") if len(roots) == 1 else ""
        total_unpacked = 0
        for info in infos:
            raw_name = str(info.filename or "")
            if prefix and raw_name.startswith(prefix):
                rel = raw_name[len(prefix):]
            elif not prefix:
                rel = raw_name
            else:
                continue
            if not rel or not _is_whitelisted(rel):
                continue
            _safe_rel_parts(rel)
            total_unpacked += int(info.file_size or 0)
            if total_unpacked > _ZIP_UNPACKED_MAX_BYTES:
                raise UpdateError("UPDATE_VERIFY_FAILED", "解压后文件总体积异常，已中止更新")
            try:
                data = zf.read(info)
            except Exception as e:  # noqa: BLE001
                raise UpdateError("UPDATE_DOWNLOAD_FAILED", "解压文件 %s 失败：%s" % (rel, short_err(e)))
            dst = _safe_join(staging_dir, rel)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            with open(dst, "wb") as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
            seen[rel] = True
    finally:
        zf.close()
    if _PLUGIN_JSON_REL not in seen:
        raise UpdateError("UPDATE_DOWNLOAD_FAILED", "远端压缩包缺少 .codebuddy-plugin/plugin.json，已中止更新")
    return sorted(seen.keys())


def _valid_plugin_meta_dirs(plugins_root, marketplace_dir):
    if not plugins_root or not marketplace_dir:
        return False
    pr = os.path.abspath(plugins_root)
    md = os.path.abspath(marketplace_dir)
    return (os.path.basename(pr).lower() == "plugins"
            and os.path.basename(md).lower() == "workbuddy-plugins-local"
            and os.path.basename(os.path.dirname(md)).lower() == "marketplaces")


@contextlib.contextmanager
def _update_install_lock(timeout=60):
    """跨进程互斥锁保护文件切换写入阶段（Windows 命名 Mutex / POSIX flock）。"""
    if os.name == "nt":
        import ctypes

        kernel32 = ctypes.windll.kernel32
        handle = kernel32.CreateMutexW(None, False, "Local\\WorkBuddyToolbox_SelfUpdate")
        if not handle:
            raise UpdateError("UPDATE_BUSY", "无法创建自更新互斥锁，请稍后重试")
        try:
            rc = kernel32.WaitForSingleObject(handle, int(timeout * 1000))
            if rc not in (0x0, 0x80):  # WAIT_OBJECT_0 / WAIT_ABANDONED
                raise UpdateError("UPDATE_BUSY", "另一个更新进程正在执行，请稍后重试")
            try:
                yield
            finally:
                kernel32.ReleaseMutex(handle)
        finally:
            kernel32.CloseHandle(handle)
    else:
        import fcntl

        lock_path = os.path.join(tempfile.gettempdir(), "workbuddy_toolbox_selfupdate.lock")
        fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
        acquired = False
        try:
            deadline = time.monotonic() + timeout
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    acquired = True
                    break
                except OSError:
                    if time.monotonic() >= deadline:
                        raise UpdateError("UPDATE_BUSY", "另一个更新进程正在执行，请稍后重试")
                    time.sleep(0.2)
            yield
        finally:
            if acquired:
                try:
                    fcntl.flock(fd, fcntl.LOCK_UN)
                except OSError:
                    pass
            os.close(fd)


def install_from_github(owner, repo, branch, target_version, expected_sha, src_dir, plugins_root,
                        marketplace_dir, backup_root, gh_runner=None, progress_cb=None, token=None,
                        layout="plugin", extra_dirs=None):
    """从 GitHub 拉取指定版本并安全覆盖到本地安装目录。

    target_version 应为调用方已确认的目标版本（内部不会悄悄用远端最新版本覆盖它）；
    expected_sha 非空时优先作为下载 ref（40 位 commit sha 固定内容，避免可变分支被强推导致同版本代码漂移）。
    返回 {version, files_written, backup_dir, synced_dirs}；失败抛 UpdateError（尽力回滚，回滚不完整时如实报错并保留备份目录）。
    """
    target_version = _normalize_version_str(target_version)
    if not re.match(r"^\d+\.\d+\.\d+$", target_version):
        raise UpdateError("BAD_REQUEST", "目标版本号格式不正确：%s" % target_version)
    if layout not in ("plugin", "standalone"):
        raise UpdateError("BAD_REQUEST", "未知安装布局：%s" % layout)
    src_dir = os.path.abspath(src_dir)
    if not os.path.isdir(src_dir):
        raise UpdateError("UPDATE_WRITE_FAILED", "安装目录不存在：%s" % src_dir)
    ref = (expected_sha or "").strip() or branch
    if not ref:
        ref = "main"

    targets = []
    seen_t = set()
    for entry in [src_dir] + list(extra_dirs or []):
        if not entry:
            continue
        if isinstance(entry, (tuple, list)):
            raw_p, raw_l = str(entry[0] or ""), str(entry[1] or layout)
        else:
            raw_p, raw_l = str(entry), layout
        if not raw_p:
            continue
        d = os.path.abspath(raw_p)
        l = raw_l if raw_l in ("plugin", "standalone") else layout
        key = os.path.realpath(d)
        if os.path.isdir(d) and key not in seen_t:
            seen_t.add(key)
            targets.append((d, l))

    tmp_root = tempfile.mkdtemp(prefix="update-tmp-%d-" % os.getpid(), dir=src_dir)
    done_roots = []
    backups = []
    meta_backups = {}
    created_cache_dirs = []
    cache_extra_backups = []
    inner_rollback_failures = []
    inner_rollback_bdirs = []
    try:
        staging_dir = os.path.join(tmp_root, "staging")
        os.makedirs(staging_dir, exist_ok=True)

        def _fetch_via_gh():
            _notify(progress_cb, "fetch_tree")
            tree = _fetch_tree(owner, repo, ref, gh_runner)
            seen = {}
            for item in tree:
                if not isinstance(item, dict) or item.get("type") != "blob":
                    continue
                rel = item.get("path")
                if not isinstance(rel, str):
                    raise UpdateError("UPDATE_VERIFY_FAILED", "远端文件清单包含非字符串路径")
                _safe_rel_parts(rel)
                if _is_whitelisted(rel):
                    sha = str(item.get("sha") or "").strip()
                    if not re.match(r"^[0-9a-fA-F]{40}$", sha):
                        raise UpdateError("UPDATE_VERIFY_FAILED", "文件 %s 缺少有效的 blob sha" % rel)
                    seen[rel] = sha.lower()
            if _PLUGIN_JSON_REL not in seen:
                raise UpdateError("UPDATE_DOWNLOAD_FAILED", "远端仓库缺少 .codebuddy-plugin/plugin.json，已中止更新")
            _notify(progress_cb, "download_blobs")
            _download_blobs(owner, repo, [(r, seen[r]) for r in sorted(seen)], staging_dir, gh_runner, progress_cb)
            return sorted(seen.keys())

        staged_files = None
        zip_err = None
        try:
            _notify(progress_cb, "download_zip")
            zip_bytes = download_repo_zip(owner, repo, ref, token=token)
            staged_files = _extract_zip_to_staging(zip_bytes, staging_dir)
        except UpdateError as e:
            zip_err = e
        except Exception as e:  # noqa: BLE001
            zip_err = UpdateError("UPDATE_DOWNLOAD_FAILED", short_err(e))

        if staged_files is None and gh_runner is not None:
            _notify(progress_cb, "fallback_gh")
            staged_files = _fetch_via_gh()
        elif staged_files is None:
            raise zip_err if isinstance(zip_err, UpdateError) else UpdateError("UPDATE_DOWNLOAD_FAILED", short_err(zip_err))

        _notify(progress_cb, "verify")
        _verify_staging(staging_dir, target_version, tmp_root)

        # 跨进程互斥锁只保护本地文件切换写入阶段（zip 下载与 staging 校验已在锁外完成）。
        with _update_install_lock(timeout=60):
            applied_counts = []
            for idx, (root, root_layout) in enumerate(targets):
                old_version = _read_old_version(root)
                _notify(progress_cb, "backup" if idx == 0 else "backup_extra:%d/%d" % (idx + 1, len(targets)))
                extra_rels = [".toolbox-version"] if root_layout == "standalone" else []
                try:
                    backup_dir, backed = _backup_existing(
                        root, staged_files, backup_root, old_version, target_version, layout=root_layout,
                        extra_target_rels=extra_rels)
                except Exception as e:  # noqa: BLE001
                    raise UpdateError("UPDATE_WRITE_FAILED", "创建更新前备份失败，未改动源文件：%s" % e)
                backups.append(backup_dir)
                _notify(progress_cb, "install" if idx == 0 else "install_extra:%d/%d" % (idx + 1, len(targets)))
                # _install_to_source 自身失败会先回滚本目录未完成的写入；外层 except 再统一回滚之前已完成的其它目录。
                try:
                    applied = _install_to_source(
                        root, staged_files, staging_dir, backed, layout=root_layout, backup_dir=backup_dir)
                except UpdateError as e:
                    inner_rollback_failures.extend(getattr(e, "rollback_failures", None) or [])
                    inner_rollback_bdirs.extend(getattr(e, "rollback_backup_dirs", None) or [])
                    raise
                done_roots.append((root, backed, backup_dir, applied))
                applied_counts.append(len(applied))
            plugin_src = next((r for r, l in targets if l == "plugin"), None)
            if plugin_src and _valid_plugin_meta_dirs(plugins_root, marketplace_dir):
                _notify(progress_cb, "sync_cache")
                cache_dir = os.path.join(os.path.abspath(plugins_root), *_CACHE_SUBDIR, target_version)
                # 预存元数据原始字节与新建缓存目录标记：一旦后续步骤失败，连 JSON 元数据与新缓存目录一并完整回滚。
                for mp in (
                    os.path.join(os.path.abspath(plugins_root), "installed_plugins.json"),
                    os.path.join(os.path.abspath(marketplace_dir), ".codebuddy-plugin", "marketplace.json"),
                ):
                    if os.path.isfile(mp) and mp not in meta_backups:
                        with open(mp, "rb") as mf:
                            meta_backups[mp] = mf.read()
                if not os.path.exists(cache_dir):
                    created_cache_dirs.append(cache_dir)
                else:
                    # 已存在的缓存目录：只备份将被覆盖的文件（含此前不存在的记 None），回滚时精准恢复而不删整个目录。
                    try:
                        cache_extra_backups = _backup_paths_for_rollback(
                            cache_dir, staged_files, backups[0], subdir="cache_files")
                    except Exception as e:  # noqa: BLE001
                        raise UpdateError("UPDATE_WRITE_FAILED", "备份已存在缓存目录失败，未改动缓存文件：%s" % e)
                # 用已更新的插件源目录复制一份干净的新版本缓存
                try:
                    _sync_cache_and_meta(
                        plugin_src, cache_dir, staged_files, staging_dir, plugins_root, marketplace_dir, target_version)
                except UpdateError:
                    raise
                except Exception as e:  # noqa: BLE001
                    raise UpdateError("UPDATE_WRITE_FAILED", "同步版本缓存或安装记录失败：%s" % e)

            _prune_old_backups(backup_root, keep=5)
        _notify(progress_cb, "done")
        return {
            "version": target_version,
            "files_written": sum(applied_counts) if len(applied_counts) == 1 else applied_counts[0],
            "backup_dir": os.path.abspath(backups[0]),
            "backups": [os.path.abspath(b) for b in backups],
            "synced_dirs": [os.path.abspath(d) for d, _l in targets],
        }
    except Exception as e:
        # 兜底回滚所有已完成写入的目录、已存在缓存目录内的覆盖文件与 JSON 元数据。
        # 只有回滚全部成功才宣称回滚完成；备份目录在回滚不完整时一律保留并在报错中给出绝对路径。
        rollback_failures = list(inner_rollback_failures)
        for item in reversed(done_roots):
            root, backed, _bdir, applied_pairs = item
            try:
                rollback_failures.extend(_rollback_source(root, applied_pairs, backed))
            except Exception as rb_e:  # noqa: BLE001
                rollback_failures.append("%s: %s" % (root, short_err(rb_e)))
        try:
            rollback_failures.extend(_rollback_extra_paths(cache_extra_backups))
        except Exception as rb_e:  # noqa: BLE001
            rollback_failures.append("cache: %s" % short_err(rb_e))
        for mp, raw_bytes in meta_backups.items():
            try:
                _atomic_write_bytes(mp, raw_bytes)
            except Exception as rb_e:  # noqa: BLE001
                rollback_failures.append("%s: %s" % (mp, short_err(rb_e)))
        for cdir in created_cache_dirs:
            try:
                if os.path.isdir(cdir):
                    shutil.rmtree(cdir)
                    if os.path.exists(cdir):
                        rollback_failures.append("%s: 删除新建缓存目录失败" % cdir)
            except Exception as rb_e:  # noqa: BLE001
                rollback_failures.append("%s: %s" % (cdir, short_err(rb_e)))
        if rollback_failures:
            bdirs = list(backups) + list(inner_rollback_bdirs)
            orig = getattr(e, "orig_cause", e)
            err = UpdateError(getattr(e, "code", "UPDATE_WRITE_FAILED"),
                              _format_rollback_failure_msg(orig, rollback_failures, bdirs))
            raise err from e
        if isinstance(e, UpdateError):
            raise
        raise UpdateError(getattr(e, "code", None) or "UPDATE_WRITE_FAILED",
                          "更新失败，已完成回滚到更新前文件：%s" % short_err(e)) from e
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)
