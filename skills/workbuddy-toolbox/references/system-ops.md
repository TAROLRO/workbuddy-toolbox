# 开机自启、诊断、安装更新卸载与本地服务维护（按需查阅）

> 用户要装/卸工具箱、开关机自启、排查本地服务或面板更新时使用。本文件含 `install.ps1` 参数表与维护红线。

## 现行维护要点（本地服务与自更新打包）

- Web 面板服务：默认监听 `127.0.0.1:8765`，健康检查 `GET /api/health`（免 token），业务接口带请求头 `X-WBT-Token`（token 在 `~/.workbuddy/toolbox/ui-token`，**绝不打印到对话或日志摘要里**）。
- 启动与重启（**含防沙箱黑名单红线**）：面板没开时，由**用户在普通系统终端**运行 `python "<技能目录>/scripts/wb_toolbox.py" ui start`（幂等，已运行直接复用并返回 `url`），**不要另起多个游离 `serve` 进程**。**严禁在 WorkBuddy Agent 会话/沙箱内部执行 `ui start`、直接 `serve` 或用 `schtasks`/`Start-ScheduledTask` 重启服务**：沙箱内拉起的进程会被安全策略加入黑名单，导致 `autostart status` 报 `available:false` 或服务运行异常。需要重启加载新 Python 代码时，指引用户在 **WorkBuddy 之外的本机 PowerShell 窗口**操作（或直接重启 Windows）：先 `Get-NetTCPConnection -LocalPort 8765 -State Listen` 查 PID，并用 `Get-CimInstance Win32_Process -Filter "ProcessId=<PID>"` 确认 `CommandLine` 含 `wb_toolbox`（守护进程同理核对命令行含 `wb_toolbox` 与 `daemon`），再 `Stop-ScheduledTask -TaskName 'WorkBuddyToolbox-Web'` / `Stop-ScheduledTask -TaskName 'WorkBuddyToolbox-Daemon'` → 确认对应已核验 PID 退出（未退出才 `Stop-Process -Id <已核验PID>`）→ `Start-ScheduledTask -TaskName 'WorkBuddyToolbox-Web'`、`Start-ScheduledTask -TaskName 'WorkBuddyToolbox-Daemon'` → 轮询 `http://127.0.0.1:8765/api/health` 恢复。禁止宽泛杀 `python.exe`/`pythonw.exe`、禁止在对话里调 `restart_service` 暴力重拉，更**严禁杀掉真实 WorkBuddy 桌面客户端进程**或手改/删除 `.info`、`.logged-out`（切号只能走 `accounts switch` 预检通道）。
- 安装/更新白名单（v1.7.0 已补齐配套）：`install.ps1` 插件模式会复制 `.codebuddy-plugin`、`ai.workbuddy`、`skills`、`agents`（含 `session-titler.md` 子代理）与 `README.md`、`LICENSE`、`install.ps1`；`wb_update.py` 面板一键更新白名单为 `skills/workbuddy-toolbox/` 目录前缀（含全部 `references/*.md`、`wb_titles.py`、`titles.js/css`，排除 `__pycache__`）加上 `.codebuddy-plugin/plugin.json`、`README.md`、`LICENSE`、`install.ps1`、`agents/session-titler.md`。
- 自更新安全与回滚契约：版本比较使用严格 SemVer（忽略 `+build` 元数据、预发布如 `rc1` 低于正式版、统一剥单个 `v` 前缀），`install_from_github` 只安装调用方确认的 `target_version`（内部不重查覆盖）；带 `Authorization` 的下载跟随重定向时**跨 origin（协议/主机/端口任一不同）强制剥离 `Authorization` 与 `Proxy-Authorization`**；文件切换阶段有跨进程互斥锁 `Local\WorkBuddyToolbox_SelfUpdate`；备份覆盖 `plugin.json`、`.toolbox-version`（standalone）、**已存在缓存目录中将被覆盖的文件**及元数据 JSON；回滚写回全部走原子替换，**只有回滚全部成功才宣称「已回滚到更新前文件」**，任一失败报「部分文件回滚未完成」并在报错中给出保留未删的备份目录绝对路径。
- 本地隔离回归测试：仓库根目录 `tests/test_audit_regressions.py` 可用 `python -B -W error::ResourceWarning tests/test_audit_regressions.py` 运行（仅用 Python 标准库 `unittest`，38 个测试方法覆盖共享圈/洞察/血缘/命名/核心工具箱/更新与安装 6 个测试类）。测试会把 `WORKBUDDY_CONFIG_DIR`/`HOME`/`USERPROFILE` 全部重定向到临时目录，并对 `schtasks`/`taskkill`/PowerShell 等系统命令（子类化 `subprocess.Popen` 拦截，保留类型继承）和非本机 loopback 出站网络设硬拦截，绝不触碰真实凭据、真实数据库或计划任务，测试结束自动清理临时目录且不生成 `.pyc`。
- 插件市场包根含 `agents/session-titler.md`，`.codebuddy-plugin/plugin.json` 通过 `"agents": ["./agents/session-titler.md"]` 声明子代理；更新或安装后若宿主未立即识别新子代理，提示用户重启 WorkBuddy 客户端让插件重新加载。

---

## 6. 开机自启签到与派猫猫（Windows）

自 v1.6.6 起，`autostart` CLI 与 Web 面板「设置 → 通用 → 开机自启」完全统一：只使用 `WorkBuddyToolbox-Web`（Web 面板服务）和 `WorkBuddyToolbox-Daemon`（常驻守护）两个登录计划任务，不再创建第三套 `WorkBuddyToolbox-AutoCheckin` 任务，也不再写启动文件夹 VBS。

- 开启：`... autostart install`（注册或启用上述两个计划任务，允许电池供电、无执行时长强杀；若检测到旧版遗留的 `WorkBuddyToolbox-AutoCheckin` 或 VBS 启动脚本会一并清理；**不会杀掉当前正在运行的守护进程**，`--backend` 参数仅为兼容保留，统一走双计划任务）。
  - 后台守护按当前 `auto_checkin` / `travel_auto_enabled` 开关执行自动签到与派猫，派出后定时领取，并负责自动接力的定时检查。
- 状态：`... autostart status`（返回 `installed` / `enabled`（双核心任务均已注册且启用时为 true）、`core_tasks_installed`、`available`、`backend`（`task` / `legacy` / `none` / `unknown`）、`tasks`、`daemon_running` 等）。**注意 `installed` / `enabled` 允许为 `null`**：当沙箱或安全策略拦截 `schtasks` 查询（`available:false`、`installed:null`、`enabled:null`、`backend:"unknown"`、`summary` 含「不代表未安装」）时，**必须向用户如实说明「当前环境查询受限、无法确认自启状态，不代表未安装」**，严禁据此声称用户「未开启/未安装自启」或擅自重装自启；只有 `installed:false`（`available:true`）才是确实未安装。`daemon_running` 表示守护心跳健康（进程在但超 4 分钟无心跳视为异常）。
- 关闭自启：`... autostart uninstall`（禁用上述两个计划任务的自启并清理旧版自启残留；**不会中断当前正在运行的面板与守护进程**，下次登录 Windows 不再自动启动）。
- 自启守护进程不消耗模型 Token；日志在 `~/.workbuddy/toolbox/logs/checkin.log`（守护进程日志 `daemon.log`）。
- **参数、任务范围与状态核验契约（v1.7.2 修复 B-P1-01 等）**：
  - 任务启动参数 `_tr_arg_line` 固定为 `"<wb_toolbox.py 绝对路径>" serve --port <端口> --quiet`（Web 任务）与 `"<wb_toolbox.py 绝对路径>" daemon --silent --delay 45`（守护任务），**包含带双引号的脚本路径**，杜绝重启后只启动裸 Python 无脚本导致不自启；PowerShell 注册优先（允许电池供电、切电池不停止、`ExecutionTimeLimit` 为零即不强杀），失败回退 `schtasks /Create /TR`，stderr 字节经 `_decode_console_bytes` 兼容 GBK/UTF-8 解码。
  - 面板开关启停 `targets` 仅限 `_AUTOSTART_CORE_TASKS`（`Web` 与 `Daemon` 两个核心任务），不会误启残留旧任务；开启时若旧 `WorkBuddyToolbox-AutoCheckin` 仍存在会 best-effort 执行 `/DISABLE` 防止与守护进程重复签到（CLI `autostart install/uninstall` 另走 `_clean_legacy_autostart_entries` 清理旧任务与启动目录 VBS）。
  - 状态查询并行 `schtasks /Query /XML` 解析语言无关的 `<Enabled>`（解析不到回退 `LIST /V`），非「任务不存在」的查询失败一律记 `exists:null / enabled:null` 与 `available:false`，不误报未安装；`autostart uninstall` 失败时透传底层原始 `error.code`（如 `AUTOSTART_UNAVAILABLE` / `AUTOSTART_FAILED`）及 `autostart` 字段，统一退出码 1。
  - 守护心跳由独立后台线程 `wbt-daemon-heartbeat` 每 15 秒写入，不再只在批处理末尾写心跳——多账号网络慢导致单轮批处理超过 4 分钟时，不会被误判为「守护卡死」（`daemon_running` 误报 false）。
- 安装/关闭前先向用户确认；同样遵守「不在 Agent 沙箱内拉起或重启自启服务」的红线。

## 7. 诊断

- `... doctor --online`：检查客户端运行时、凭据位置、Token 解密、绑定账号数、自启任务、签到接口连通性。
- 命令返回非 `ok` 时先读 `report` / `message` 并如实转述，不要自行猜测原因，也不要重试写操作。
- 完整错误码清单与处理方式见 [references/errors.md](errors.md)（`RUNTIME_NOT_FOUND`、`NO_AUTH`、`KEY_MISMATCH`、`DB_LOCKED`、`SNAPSHOT_EXPIRED`、`PRECHECK_UNVERIFIED`、`SNAPSHOT_WRITE_FAILED`、`SWITCH_VERIFY_FAILED`、`OAUTH_*`、`TARGET_LOW`、`TRAVEL_*` 等）；与安全相关的三个预检状态以「能力边界 → 必须遵守」为准。

## 8. 安装、更新与卸载（在本机部署，或用户让你帮他装）

用户说「帮我装一下 WorkBuddy 工具箱 / 更新工具箱 / 卸载工具箱」时按这里做。仓库：`https://github.com/TAROLRO/workbuddy-toolbox`（Windows 10/11 + Python 3.8+，脚本自己会找 Python）。

**先找 `install.ps1`**

- 本 SKILL.md 所在目录向上两级就是仓库根（`skills/workbuddy-toolbox` → `skills` → 仓库）；里面有 `install.ps1` 就就地用它。
- 没有（比如在客户端插件缓存里运行）就先克隆：`git clone https://github.com/TAROLRO/workbuddy-toolbox.git <临时目录或用户指定目录>`。

**再选参数执行**（用 powershell 运行；脚本本身普通用户权限即可。**自 v1.6.1 起，运行 install.ps1 默认就会注册并立即启动开机自启计划任务**）

| 用户想要 | 命令 |
|---|---|
| 标准安装（独立工具 + 默认开机自启） | `powershell -ExecutionPolicy Bypass -File <仓库>\install.ps1`（默认开启自启） |
| 标准安装并自动打开浏览器面板 | 加 `-StartUI`（若自启已把面板服务拉起，只会打开网页不会重复起进程）。自 v1.7.2 起 `-StartUI` 在局部 `$ErrorActionPreference='Continue'` 下调起面板并同时校验 `$LASTEXITCODE` 与返回 JSON 的 `ok`，未就绪先回退一次 `ui start` 再核验，仍失败则 `throw`（非零退出码），绝不假报「完成。」 |
| 连插件一起装 | `-Mode both -StartUI`（或 `-Mode plugin`；默认同样开启自启，任务指向插件目录脚本） |
| 显式不要开机自启 | 加 `-NoAutostart`（只有用户明确说不要自启时才加；现在若机器上已存在旧自启任务，会同时对 `WorkBuddyToolbox-Web`/`WorkBuddyToolbox-Daemon` 执行禁用并如实报告，不只是跳过注册） |
| 兼容旧命令 `-Autostart` | 仍可正常执行（等价于默认行为，不会报错） |
| 换目录 / 换端口 | `-TargetDir <路径>` / `-Port <端口>` |
| 卸载 | `-Uninstall`（删除安装目录、停止并注销 `WorkBuddyToolbox-Web`/`WorkBuddyToolbox-Daemon` 两个计划任务；`~/.workbuddy/toolbox/` 里的账号数据、备份、日志保留，不要替用户删）。**卸载安全保护**：`Remove-Item -Recurse` 前必须通过 `Test-SafeToolboxUninstallDir`（非盘符根/用户目录/`AppData` 等系统目录、不是仓库或当前目录本身或其祖先目录、且目录内含真实身份标记：插件模式核验 `plugin.json` 的 `name == 'workbuddy-toolbox'`，standalone 核验 `scripts\wb_toolbox.py` 特征）；任一不满足则跳过删目录并在摘要「未删除目录（安全保护未通过）」如实列出。JSON 清单清理用无 BOM 原子写回（`-Depth 32`，先备份 `.bak-uninstall`），只删路径确实指向该安装目录的引用，且卸载无需仓库源码目录在场即可独立运行 |
| 重复执行 / 覆盖更新 | 重跑同样命令即可，计划任务会指向同一安装目录并保持启用 |

**装完后**
- 主动告知用户：「已默认开启开机自启（`WorkBuddyToolbox-Web` 与 `WorkBuddyToolbox-Daemon`），以后登录 Windows 会自动运行；如需关闭可在面板 设置 → 通用 → 开机自启 关闭。」
- `-Mode plugin` / `-Mode both`：提醒用户重启 WorkBuddy，在插件页安装 / 启用「WorkBuddy 工具箱」；插件页看不到时，把本地插件目录 `%USERPROFILE%\.workbuddy\plugins\marketplaces\workbuddy-plugins-local` 加进插件页再重开。
- 面板服务已由自启任务启动时，直接告诉用户访问 `http://127.0.0.1:8765/` 即可，不要再手动 `ui start` 另起游离进程。

**边界**

- 安装属于写操作：用户明确要求「安装工具箱」即视为同意默认安装项（含开启开机自启），执行后如实告知已开启；若只是重跑脚本升级但用户曾表达不要自启，加 `-NoAutostart`。单独在面板/CLI 改自启开关或执行 `-Uninstall` 前先向用户确认。
- 脚本报错、找不到 Python、执行策略拦截时，把 `install.ps1` 的原始输出转述给用户；执行策略问题建议改用 `powershell -ExecutionPolicy Bypass -File <仓库>\install.ps1 ...`。
- **维护 `install.ps1` 必须保留 UTF-8 BOM（`EF BB BF`）**：脚本含中文注释与字符串，若被编辑器另存为无 BOM UTF-8，Windows PowerShell 5.1 会按 ANSI/GBK 误读导致语法或乱码错误。改后可用 `head -c 3 install.ps1 | od -An -tx1` 核对为 `ef bb bf`，并跑回归测试 `test_install_ps1_bom_and_safety_structure`。`marketplace.json` 条目路径使用 `'./' + (Split-Path -Leaf $PluginDest)` 幂等拼接，重复安装不产生重复项。
- 不要修改 `~/.workbuddy/toolbox/` 下的账号数据、不要改系统代理或环境变量、不要安装第三方 Python 包。
