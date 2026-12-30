#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""workbuddy-toolbox 一键更新引擎（纯标准库，严禁 import wb_toolbox）。

由 wb_toolbox 通过参数注入路径与 gh_runner 调用；所有下载与校验均在独立暂存目录完成，
全部通过后才备份并原子覆盖源目录，写盘异常自动回滚。
"""

import base64
import datetime
import hashlib
import io
import json
import os
import py_compile
import re
import shutil
import tempfile
import urllib.error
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


def _backup_existing(src_dir, staged_files, backup_root, old_version, target_version, layout="plugin"):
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
        trel = _target_rel(rel, layout)
        if not trel:
            continue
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


def _rollback_source(src_dir, applied, backed):
    for item in reversed(applied):
        trel = item[1] if isinstance(item, (tuple, list)) else item
        dst = _safe_join(src_dir, trel)
        try:
            if trel in backed:
                with open(backed[trel], "rb") as bf:
                    data = bf.read()
                with open(dst, "wb") as tf:
                    tf.write(data)
                    tf.flush()
            elif os.path.isfile(dst):
                os.remove(dst)
        except OSError:
            pass


def _clear_scripts_pycache(root, layout="plugin"):
    rel_scripts = "scripts" if layout == "standalone" else _SCRIPTS_REL_DIR
    pyc = os.path.join(os.path.abspath(root), *rel_scripts.split("/"), "__pycache__")
    real_root = os.path.realpath(os.path.abspath(root))
    real_pyc = os.path.realpath(pyc)
    if os.path.basename(real_pyc) == "__pycache__" and real_pyc.startswith(real_root + os.sep):
        shutil.rmtree(real_pyc, ignore_errors=True)


def _install_to_source(src_dir, staged_files, staging_dir, backed, layout="plugin"):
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
            _atomic_write_bytes(os.path.join(os.path.abspath(src_dir), ".toolbox-version"),
                                (_read_staged_version(staging_dir) + "\n").encode("utf-8"))
        _clear_scripts_pycache(src_dir, layout)
    except Exception as e:  # noqa: BLE001
        _rollback_source(src_dir, applied, backed)
        raise UpdateError("UPDATE_WRITE_FAILED", "写入插件源目录失败，已回滚到更新前文件：%s" % e)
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


def _http_get_bytes(url, token=None, max_bytes=_ZIP_MAX_BYTES, timeout=45):
    """直连优先（绕过失效本机代理），网络层失败时回退系统默认代理；HTTP 4xx 直接抛出。"""
    headers = {"User-Agent": "workbuddy-toolbox-updater"}
    if token:
        headers["Authorization"] = "Bearer " + token
    last_exc = None
    openers = ((urllib.request.build_opener(urllib.request.ProxyHandler({})), min(timeout, 18)),
               (urllib.request.build_opener(), timeout))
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


def install_from_github(owner, repo, branch, target_version, expected_sha, src_dir, plugins_root,
                        marketplace_dir, backup_root, gh_runner=None, progress_cb=None, token=None,
                        layout="plugin", extra_dirs=None):
    """从 GitHub 拉取指定版本并安全覆盖到本地安装目录。

    - 一视同仁：无论是否安装/登录 gh、有无 GitHub 账号，都优先下载 zip 整包（公开仓库匿名即可）；
      仅当 zip 下载/解压失败且本机有可用 gh_runner 时，才回退 gh tree+blobs 逐文件通道（兼容私有仓库）。
    - layout="plugin"：覆盖插件源目录（仓库目录结构），并同步插件缓存与 installed_plugins.json；
      layout="standalone"：把 skills/workbuddy-toolbox/* 映射到独立工具根目录（scripts/ web/ ...），不碰插件缓存。
    - extra_dirs：额外需要一并同步的安装根目录（如计划任务仍在引用的旧 cache 目录），同样先备份、失败回滚。
    返回 {version, files_written, backup_dir, synced_dirs}；失败抛 UpdateError（已写入目录自动回滚）。
    """
    if not re.match(r"^\d+\.\d+\.\d+$", str(target_version or "")):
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
    meta_backups = {}
    created_cache_dirs = []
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

        applied_counts = []
        backups = []
        for idx, (root, root_layout) in enumerate(targets):
            old_version = _read_old_version(root)
            _notify(progress_cb, "backup" if idx == 0 else "backup_extra:%d/%d" % (idx + 1, len(targets)))
            try:
                backup_dir, backed = _backup_existing(
                    root, staged_files, backup_root, old_version, target_version, layout=root_layout)
            except Exception as e:  # noqa: BLE001
                raise UpdateError("UPDATE_WRITE_FAILED", "创建更新前备份失败，未改动源文件：%s" % e)
            _notify(progress_cb, "install" if idx == 0 else "install_extra:%d/%d" % (idx + 1, len(targets)))
            # _install_to_source 自身失败会先回滚本目录未完成的写入；外层 except 再统一回滚之前已完成的其它目录。
            applied = _install_to_source(root, staged_files, staging_dir, backed, layout=root_layout)
            done_roots.append((root, backed, backup_dir, applied))
            backups.append(backup_dir)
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
    except Exception:
        # 兜底回滚所有已完成写入的目录与 JSON 元数据，保证绝不留下半新半旧的安装
        for item in reversed(done_roots):
            root, backed, _bdir, applied_pairs = item
            try:
                _rollback_source(root, applied_pairs, backed)
            except Exception:  # noqa: BLE001
                pass
        for mp, raw_bytes in meta_backups.items():
            try:
                _atomic_write_bytes(mp, raw_bytes)
            except Exception:  # noqa: BLE001
                pass
        for cdir in created_cache_dirs:
            try:
                if os.path.isdir(cdir):
                    shutil.rmtree(cdir, ignore_errors=True)
            except Exception:  # noqa: BLE001
                pass
        raise
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)
