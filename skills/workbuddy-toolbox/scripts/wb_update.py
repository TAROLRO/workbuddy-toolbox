#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""workbuddy-toolbox 一键更新引擎（纯标准库，严禁 import wb_toolbox）。

由 wb_toolbox 通过参数注入路径与 gh_runner 调用；所有下载与校验均在独立暂存目录完成，
全部通过后才备份并原子覆盖源目录，写盘异常自动回滚。
"""

import base64
import datetime
import hashlib
import json
import os
import py_compile
import re
import shutil
import tempfile


class UpdateError(Exception):
    """一键更新业务异常，带稳定 error.code。"""

    def __init__(self, code, message):
        self.code = code
        self.message = message
        super().__init__(message)

    def to_dict(self):
        return {"ok": False, "error": {"code": self.code, "message": self.message}}


_WHITELIST_EXACT = (".codebuddy-plugin/plugin.json", "README.md", "LICENSE", "install.ps1")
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
    pj = os.path.join(os.path.abspath(src_dir), ".codebuddy-plugin", "plugin.json")
    try:
        with open(pj, "r", encoding="utf-8") as f:
            obj = json.loads(f.read() or "{}")
        ver = str(obj.get("version") or "").strip()
        if ver:
            return re.sub(r"[^0-9A-Za-z._-]", "_", ver)[:64]
    except Exception:  # noqa: BLE001
        pass
    return "unknown"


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
    got_ver = str(pj.get("version") or "").strip()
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
    for fname in ("wb_toolbox.py", "wb_share.py", "wb_lineage.py", "wb_update.py"):
        fp = os.path.join(scripts_dir, fname)
        if os.path.isfile(fp):
            try:
                py_compile.compile(fp, cfile=os.path.join(pyc_dir, fname + ".pyc"), doraise=True)
            except Exception as e:  # noqa: BLE001
                raise UpdateError("UPDATE_VERIFY_FAILED", "脚本 %s 编译检查未通过：%s" % (fname, e))
    index_html = _safe_join(staging_dir, _INDEX_HTML_REL)
    if not os.path.isfile(index_html) or os.path.getsize(index_html) <= 100:
        raise UpdateError("UPDATE_VERIFY_FAILED", "下载包的 web/index.html 缺失或内容异常（过小）")


def _backup_existing(src_dir, staged_files, backup_root, old_version, target_version):
    base_name = "%s_%s" % (old_version, datetime.datetime.now().strftime("%Y%m%d_%H%M%S"))
    backup_dir = os.path.join(os.path.abspath(backup_root), base_name)
    n = 0
    while os.path.exists(backup_dir):
        n += 1
        backup_dir = os.path.join(os.path.abspath(backup_root), "%s_%d" % (base_name, n))
    files_root = os.path.join(backup_dir, "source_files")
    os.makedirs(files_root, exist_ok=True)
    backed = {}
    for rel in staged_files:
        dst = _safe_join(src_dir, rel)
        if os.path.isfile(dst):
            bpath = _safe_join(files_root, rel)
            os.makedirs(os.path.dirname(bpath), exist_ok=True)
            shutil.copy2(dst, bpath)
            backed[rel] = bpath
    manifest = {
        "old_version": old_version,
        "new_version": target_version,
        "created_at": _utc_iso_z(),
        "files": sorted(backed.keys()),
    }
    _atomic_write_json(os.path.join(backup_dir, "manifest.json"), manifest)
    return backup_dir, backed


def _rollback_source(src_dir, applied, backed):
    for rel in reversed(applied):
        dst = _safe_join(src_dir, rel)
        try:
            if rel in backed:
                with open(backed[rel], "rb") as bf:
                    data = bf.read()
                with open(dst, "wb") as tf:
                    tf.write(data)
                    tf.flush()
            elif os.path.isfile(dst):
                os.remove(dst)
        except OSError:
            pass


def _install_to_source(src_dir, staged_files, staging_dir, backed):
    applied = []
    try:
        for rel in staged_files:
            dst = _safe_join(src_dir, rel)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            with open(_safe_join(staging_dir, rel), "rb") as f:
                data = f.read()
            _atomic_write_bytes(dst, data)
            applied.append(rel)
    except Exception as e:  # noqa: BLE001
        _rollback_source(src_dir, applied, backed)
        raise UpdateError("UPDATE_WRITE_FAILED", "写入插件源目录失败，已回滚到更新前文件：%s" % e)
    return applied


def _sync_cache_and_meta(src_dir, cache_dir, staged_files, staging_dir, plugins_root, marketplace_dir, new_version):
    if not os.path.isdir(cache_dir):
        os.makedirs(cache_dir, exist_ok=True)
        shutil.copytree(
            src_dir, cache_dir, dirs_exist_ok=True,
            ignore=shutil.ignore_patterns(".git", "__pycache__", "*.pyc", "*.pyo", "docs", "update-tmp*"),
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


def install_from_github(owner, repo, branch, target_version, expected_sha, src_dir, plugins_root,
                        marketplace_dir, backup_root, gh_runner, progress_cb=None):
    """从 GitHub 拉取指定版本插件并安全覆盖到 src_dir，同步缓存与安装记录。

    返回 {version, files_written, backup_dir}；失败抛 UpdateError（源码目录自动回滚或保持原样）。
    """
    if not re.match(r"^\d+\.\d+\.\d+$", str(target_version or "")):
        raise UpdateError("BAD_REQUEST", "目标版本号格式不正确：%s" % target_version)
    src_dir = os.path.abspath(src_dir)
    if not os.path.isdir(src_dir):
        raise UpdateError("UPDATE_WRITE_FAILED", "插件源目录不存在：%s" % src_dir)
    ref = (expected_sha or "").strip() or branch
    if not ref:
        ref = "main"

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

    staged_files = sorted(seen.keys())
    tmp_root = tempfile.mkdtemp(prefix="update-tmp-%d-" % os.getpid(), dir=src_dir)
    try:
        staging_dir = os.path.join(tmp_root, "staging")
        os.makedirs(staging_dir, exist_ok=True)
        _notify(progress_cb, "download_blobs")
        _download_blobs(owner, repo, [(r, seen[r]) for r in staged_files], staging_dir, gh_runner, progress_cb)
        _notify(progress_cb, "verify")
        _verify_staging(staging_dir, target_version, tmp_root)

        old_version = _read_old_version(src_dir)
        _notify(progress_cb, "backup")
        try:
            backup_dir, backed = _backup_existing(
                src_dir, staged_files, backup_root, old_version, target_version)
        except Exception as e:  # noqa: BLE001
            raise UpdateError("UPDATE_WRITE_FAILED", "创建更新前备份失败，未改动源文件：%s" % e)

        _notify(progress_cb, "install")
        applied = _install_to_source(src_dir, staged_files, staging_dir, backed)

        _notify(progress_cb, "sync_cache")
        cache_dir = os.path.join(os.path.abspath(plugins_root), *_CACHE_SUBDIR, target_version)
        try:
            _sync_cache_and_meta(
                src_dir, cache_dir, staged_files, staging_dir, plugins_root, marketplace_dir, target_version)
        except UpdateError:
            raise
        except Exception as e:  # noqa: BLE001
            raise UpdateError("UPDATE_WRITE_FAILED", "同步版本缓存或安装记录失败：%s" % e)

        _prune_old_backups(backup_root, keep=5)
        _notify(progress_cb, "done")
        return {
            "version": target_version,
            "files_written": len(applied),
            "backup_dir": os.path.abspath(backup_dir),
        }
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)
