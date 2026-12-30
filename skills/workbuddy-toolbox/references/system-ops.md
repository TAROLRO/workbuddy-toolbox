# 开机自启、诊断、安装更新卸载与本地服务维护（按需查阅）

> 用户要装/卸工具箱、开关机自启、排查本地服务或面板更新时使用。本文件含 `install.ps1` 参数表与维护红线。

## 现行维护要点（本地服务与自更新打包）

- Web 面板服务：默认监听 `127.0.0.1:8765`，健康检查 `GET /api/health`（免 token），业务接口带请求头 `X-WBT-Token`（token 在 `~/.workbuddy/toolbox/ui-token`，**绝不打印到对话或日志摘要里**）。
- 启动与重启：面板没开优先 `python "<技能目录>/scripts/wb_toolbox.py" ui start`（幂等，已运行直接复用并返回 `url`），**不要另起多个游离 `serve` 进程**。如果由计划任务 `WorkBuddyToolbox-Web` 托管且需安全重启：先 `Get-NetTCPConnection -LocalPort 8765 -State Listen` 查 PID 并确认其命令行含 `wb_toolbox`，用 `Stop-ScheduledTask -TaskName 'WorkBuddyToolbox-Web'` → 清理残留旧 PID → `Start-ScheduledTask -TaskName 'WorkBuddyToolbox-Web'` → 轮询 `/api/health` 恢复。禁止宽泛杀 `python.exe`、禁止在对话里调 `restart_service` 暴力重拉，更**严禁杀掉真实 WorkBuddy 桌面客户端进程**或手改/删除 `.info`、`.logged-out`（切号只能走 `accounts switch` 预检通道）。
- 安装/更新白名单（v1.7.0 已补齐配套）：`install.ps1` 插件模式会复制 `.codebuddy-plugin`、`ai.workbuddy`、`skills`、`agents`（含 `session-titler.md` 子代理）与 `README.md`、`LICENSE`、`install.ps1`；`wb_update.py` 面板一键更新白名单为 `skills/workbuddy-toolbox/` 目录前缀（含全部 `references/*.md`、`wb_titles.py`、`titles.js/css`，排除 `__pycache__`）加上 `.codebuddy-plugin/plugin.json`、`README.md`、`LICENSE`、`install.ps1`、`agents/session-titler.md`。
- 插件市场包根含 `agents/session-titler.md`，`.codebuddy-plugin/plugin.json` 通过 `"agents": ["./agents/session-titler.md"]` 声明子代理；更新或安装后若宿主未立即识别新子代理，提示用户重启 WorkBuddy 客户端让插件重新加载。

---

## 6. 开机自启签到与派猫猫（Windows）

自 v1.6.6 起，`autostart` CLI 与 Web 面板「设置 → 通用 → 开机自启」完全统一：只使用 `WorkBuddyToolbox-Web`（Web 面板服务）和 `WorkBuddyToolbox-Daemon`（常驻守护）两个登录计划任务，不再创建第三套 `WorkBuddyToolbox-AutoCheckin` 任务，也不再写启动文件夹 VBS。

- 开启：`... autostart install`（注册或启用上述两个计划任务，允许电池供电、无执行时长强杀；若检测到旧版遗留的 `WorkBuddyToolbox-AutoCheckin` 或 VBS 启动脚本会一并清理；**不会杀掉当前正在运行的守护进程**，`--backend` 参数仅为兼容保留，统一走双计划任务）。
  - 后台守护按当前 `auto_checkin` / `travel_auto_enabled` 开关执行自动签到与派猫，派出后定时领取，并负责自动接力的定时检查。
- 状态：`... autostart status`（返回 `installed` / `enabled`（双核心任务均已注册且启用时为 true）、`core_tasks_installed`、`available`、`backend`（`task` / `legacy` / `none` / `unknown`）、`tasks`、`daemon_running` 等）。**注意 `installed` / `enabled` 允许为 `null`**：当沙箱或安全策略拦截 `schtasks` 查询（`available:false`、`installed:null`、`enabled:null`、`backend:"unknown"`、`summary` 含「不代表未安装」）时，**必须向用户如实说明「当前环境查询受限、无法确认自启状态，不代表未安装」**，严禁据此声称用户「未开启/未安装自启」或擅自重装自启；只有 `installed:false`（`available:true`）才是确实未安装。`daemon_running` 表示守护心跳健康（进程在但超 4 分钟无心跳视为异常）。
- 关闭自启：`... autostart uninstall`（禁用上述两个计划任务的自启并清理旧版自启残留；**不会中断当前正在运行的面板与守护进程**，下次登录 Windows 不再自动启动）。
- 自启守护进程不消耗模型 Token；日志在 `~/.workbuddy/toolbox/logs/checkin.log`（守护进程日志 `daemon.log`）。
- 安装/关闭前先向用户确认。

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
| 标准安装并自动打开浏览器面板 | 加 `-StartUI`（若自启已把面板服务拉起，只会打开网页不会重复起进程） |
| 连插件一起装 | `-Mode both -StartUI`（或 `-Mode plugin`；默认同样开启自启，任务指向插件目录脚本） |
| 显式不要开机自启 | 加 `-NoAutostart`（只有用户明确说不要自启时才加） |
| 兼容旧命令 `-Autostart` | 仍可正常执行（等价于默认行为，不会报错） |
| 换目录 / 换端口 | `-TargetDir <路径>` / `-Port <端口>` |
| 卸载 | `-Uninstall`（删除安装目录、停止并注销 `WorkBuddyToolbox-Web`/`WorkBuddyToolbox-Daemon` 两个计划任务；`~/.workbuddy/toolbox/` 里的账号数据、备份、日志保留，不要替用户删） |
| 重复执行 / 覆盖更新 | 重跑同样命令即可，计划任务会指向同一安装目录并保持启用 |

**装完后**
- 主动告知用户：「已默认开启开机自启（`WorkBuddyToolbox-Web` 与 `WorkBuddyToolbox-Daemon`），以后登录 Windows 会自动运行；如需关闭可在面板 设置 → 通用 → 开机自启 关闭。」
- `-Mode plugin` / `-Mode both`：提醒用户重启 WorkBuddy，在插件页安装 / 启用「WorkBuddy 工具箱」；插件页看不到时，把本地插件目录 `%USERPROFILE%\.workbuddy\plugins\marketplaces\workbuddy-plugins-local` 加进插件页再重开。
- 面板服务已由自启任务启动时，直接告诉用户访问 `http://127.0.0.1:8765/` 即可，不要再手动 `ui start` 另起游离进程。

**边界**

- 安装属于写操作：用户明确要求「安装工具箱」即视为同意默认安装项（含开启开机自启），执行后如实告知已开启；若只是重跑脚本升级但用户曾表达不要自启，加 `-NoAutostart`。单独在面板/CLI 改自启开关或执行 `-Uninstall` 前先向用户确认。
- 脚本报错、找不到 Python、执行策略拦截时，把 `install.ps1` 的原始输出转述给用户；执行策略问题建议改用 `powershell -ExecutionPolicy Bypass -File <仓库>\install.ps1 ...`。
- 不要修改 `~/.workbuddy/toolbox/` 下的账号数据、不要改系统代理或环境变量、不要安装第三方 Python 包。
