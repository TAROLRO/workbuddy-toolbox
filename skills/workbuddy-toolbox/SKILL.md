---
name: workbuddy-toolbox
description: WorkBuddy 桌面端的本地工具箱技能：每日签到、派猫猫旅行（手动或自动派出/定时领取）、对话全文检索与查看会话、多账号绑定与一键切换（支持分组随切随迁）、账号重新登录（OAuth 浏览器授权）、对话复制/移动工作台与完整数据迁移、会话血缘护照与内容指纹、会话分组随切规则、按批次回滚、积分池与积分接力、积分与本机用量查看、本地网页面板、开机自启签到。当用户提到 WorkBuddy 的签到、积分、余额、到期时间、用量、切换账号/切号、绑定账号、登录失效/重新登录、派猫猫旅行、自动派猫猫、对话迁移、积分接力/积分池、打开工具箱面板/界面/点按钮操作、安装开机自动签到、搜索/查找历史对话内容、按语义翻找以前的聊天记录时使用。典型说法："帮我签到"、"每日自动签到"、"开机自动签到"、"派猫猫旅行"、"派出猫猫"、"领取旅行奖励"、"开启自动派猫猫"、"看看猫猫旅行状态"、"绑定这个账号"、"切换到小号/切号"、"重新登录这个账号"、"这个账号登录失效了"、"看看我的积分/用量/余额/到期时间"、"打开工具箱面板/界面"、"我要点按钮操作"、"把对话迁移到另一个账号"、"一键迁移全部对话"、"选择对话迁移"、"完整迁移账号数据"、"把几个对话设成一组切号时自动跟着走"、"看看这个会话是从哪个号复制来的/有几个版本"、"对话复制一份保留源"、"按批次回滚某次迁移"、"积分接力"、"接力到下一个账号"、"余额不足自动换号"、"看看积分池/哪个号先到期"、"安装开机自启签到"、"安装工具箱"、"卸载工具箱"、"我之前在哪聊过 xxx"、"帮我找找哪个对话里提到 xxx"、"搜一下全部账号的对话"、"查看这个会话"。
---

# WorkBuddy 工具箱

所有能力由本技能目录下的 `scripts/wb_toolbox.py` 提供（Python 标准库，无第三方依赖）。
执行时用 Bash 运行其绝对路径：

```
python "<本技能目录的绝对路径>/scripts/wb_toolbox.py" <子命令> [参数]
```

在 Windows 的 Git Bash 里用 `python` 或 `python3` 均可。每条命令都输出 JSON：以 `ok` 判断成败，优先把 `report` / `summary` 用自然语言转述给用户；`needs_attention: true` 时必须明确提醒。

## 能力边界

**能做**

- 签到与成长中心：每日签到（幂等，可一次签全部账号）；派猫猫旅行：状态查询、手动派出/领取，以及**可独立开关的自动任务**（自动签到 `auto_checkin`、自动派猫 `travel_auto_enabled`，每天登录后与 `travel_time` 固定时刻自动执行，约 4 小时 10 分后统一领取）。
- 多账号：绑定当前登录账号、一键切换（会重启客户端）、单账号重试、OAuth 重新登录、移除绑定。
- 对话与数据：列出对话、**对话全文检索**、**查看会话**、**迁移工作台**（移动归属 `move` 与真复制副本 `copy` 显式分离）、**会话血缘账本与护照**（来源可信度、内容指纹三口径计数与五态关系、线性领先无损快进）、**分组与随切随迁**（`groups` 独立规则组，不占原生 group_id）、**按批次哈希守卫回滚**（`lineage.db` 独立 sidecar 账本，不改 WorkBuddy 表结构）。
- 积分与用量：积分余额与到期批次、本机 Token 用量、积分池排序与积分接力（手动或自动）。
- 本地网页面板（总览 / 账号与接力 / 上下文洞察 / 对话迁移，左下角「设置」支持个性化偏好、首次/升级 3 步新手引导、按需隐藏不需要的信息）、`settings` 命令查看与修改偏好、开机自启签到、环境自检 `doctor`。
- 安装与维护：用仓库里的 `install.ps1` 把工具箱装成 WorkBuddy 插件或独立工具、注册登录自启、更新、卸载（见第 8 节）。

**不做**（功能范围；遇到这类请求直接说明，不要用变通方式实现）

- 不做无上限的接口轮询：派猫猫旅行的自动流程只在「登录后 + 每日固定时刻」各触发一次，派出后固定 4 小时 10 分设一次性领取点统一领一波，不循环刷接口。
- 不内置大模型/不接外部 LLM API：所谓「AI 语义检索」由本 Agent 调 `search` 子命令换关键词、读片段、按会话汇总完成，工具箱本身只做关键词全文检索。
- 不做「每天把所有账号刷一遍」的保活刷新：refreshToken 一次性轮换，只在切换前预检时刷新，不与桌面客户端抢登录态。
- 不做跨端热切客户端内部存储、会话双写/增量同步、桌面悬浮栏、自动更新、重置默认浏览器配置。
- 不把 `~/.workbuddy/toolbox/backups/` 里的备份当作可外发、可分享的导入包（内含登录态）。
- 不支持 macOS / Linux（依赖 Windows 的命名互斥量、计划任务与路径）；国际版账号不支持成长中心，签到与旅行直接短路。

**必须遵守**（行为约束）

- 绝不读取、打印、转述任何令牌与凭据内容（`~/.workbuddy/auth/*.info`、`~/.workbuddy/keyblob`、`accounts.json` 等），只通过脚本的 JSON 结果工作。唯一例外见第 2 节：切换前预检 refreshToken 成功后，脚本会用客户端本机密钥把新令牌重新封装并写回**目标账号自己的快照**，全程不产生明文落盘、不向用户展示令牌。
- 一切写操作（`accounts switch`、`accounts login start/cancel`、`sessions migrate`、`sessions rollback`、`groups save/delete/run`、`lineage fast-forward`、`relay now`、`relay auto on/off`、`settings set`、`share_setup_apply`、`share_fill_now`、`share_inherit_apply`、`autostart install/uninstall`、`accounts bind/remove`、`travel depart`、`travel claim`、`travel auto on/off`）在执行前必须获得用户确认；`relay now` 与 `accounts switch` 会重启客户端、中断当前会话，确认时要说清楚。自动签到（`auto_checkin`）与自动派猫（`travel_auto_enabled`）默认都开启，可在面板左下角「设置 → 总览」或 `settings set --json` 独立开关，自动派猫还可用 `travel auto on|off` 开关；它们依赖开机自启守护进程，首次说明时告知用户即可。修改设置请用面板设置或 `settings set` / `travel auto` 命令（带白名单校验），**不要手改 `config.json`**。
- `accounts switch` 的 refreshToken 预检在**用户确认后、关闭客户端之前**只执行一次（同一账号刷新锁内串行；v1.6.4 起预检通过后把快照哈希 `precheck_sha` 交给 worker，写入阶段哈希一致不再二次刷新）：返回 `SNAPSHOT_EXPIRED` 时当前会话与所有文件均未改动，优先引导用户用 `accounts login start --account <账号名>`（或界面「重新登录此账号」）重新授权；返回 `PRECHECK_UNVERIFIED`（网络不可达/5xx/无法解密，刷新结果不明）时切换已暂停，**不要擅自加 `--allow-unverified` 绕过**，先确认网络或重新登录后再试；返回 `SNAPSHOT_WRITE_FAILED` 时新令牌已轮换但没写回主快照（可能已在同目录留下 `<uid>.info.rotated-*` 可恢复副本），同样不要重复切换，先告知用户原因。
- 不要循环重复调用签到、派出、领取等接口；数字一律照脚本返回值汇报，不估算、不编造。
- 脚本是非官方工具，依赖客户端本地凭据与官方接口；客户端大版本更新后可能失效。遇到认证/格式类错误时如实告知，不要尝试绕过。

## 0. 本地 Web 控制台（主入口；后端常驻 + 浏览器访问，不依赖客户端运行）

- 控制台为「本地后端服务 + 浏览器前端」：服务常驻监听 `http://127.0.0.1:8765/`，登录 Windows 后由 **Windows 任务计划程序**（当前用户、`AtLogOn`：任务 `WorkBuddyToolbox-Web` 与 `WorkBuddyToolbox-Daemon`，父进程为 `svchost.exe`）自动拉起，**不依赖 Agent 沙箱，也不依赖 WorkBuddy 客户端运行**。View 分四页：
  - **总览**：积分余额、今日签到（卡片右上角自绘下拉可切换到「派猫猫旅行」；旅行卡片底部按当前开关与时间显示自动签到/派猫规则与待领取时间，开关在左下角「设置 → 总览」）、7 天积分/Token 趋势、积分批次、最近对话
  - **账号与接力**：账号池（切换/移除）、绑定当前账号，以及合并为一张卡的「积分接力」（上半部「手动交接一次」+ 下半部「自动值守」开关/阈值/间隔/最近状态；手动与自动共用同一套 `_relay_handoff_core` 交接规则）
  - **上下文洞察**：含 2 个二级页签（`data-instab`）：「会话与检索」（`sessions`，默认落在此页，会话卡在第一屏直接可见）与「用量与统计图表」（`charts`）；上方账号范围与日期范围工具条常显。会话卡带「查看会话」「副本与来源」「迁移」三按钮：「查看会话」打开全文阅读器（目录跳转、关键词查找），「副本与来源」直接跳到对话迁移「来源与版本」并打开这篇的详情抽屉（`?view=migration&mtab=ledger&passport=<sid>`），「迁移」跳到「复制与移动」并自动勾选；「对话检索」按关键词跨全部账号搜聊天正文，并可「复制给 AI 检索」让本 Agent 用 `search` 命令做语义筛选汇总。在图表页点击技能/工具/命令统计行会自动切回「会话与检索」并应用筛选；支持 URL `?view=insights&itab=sessions|charts` 深链
  - **对话迁移**（内含 4 个二级页签 `data-mgtab` 值不变；页面最上方二级页签之上还有 v1.6.0「共享与同步总览」挂载点 `#wbShareBannerMount`）：
    * **复制与移动**（`workbench`）：三栏（选择来源与已选 → 对话列表 → 处理前检查）；「复制副本」（默认或按 `mg_default_mode`，源账号保留，生成新会话 ID）与「移动过去」（源不再显示）显式分开；两边内容不一样时逐条选并存/跳过；空选绝不迁移；复制不碰云端同步映射与 `session_usage`。默认简洁模式（`mg_show_tech=false`）隐藏 `L-` 编号、`hash` 串与来源标签。
    * **来源与版本**（`ledger`）：看同一篇对话在各账号的副本数、不同内容版本数与人话「关系结论」，点「详情」（`mg_passport`）打开「对话详情」抽屉看版本分组、复制记录（`copy_records` 与「复制自 xx」标签）、下拉双选对比两份差异（`#ppCmpA`/`#ppCmpB` + 「对比差异」按钮）与来源操作记录，可把多出的新内容补到另一份，每份本地副本行都有「阅读全文」按钮（`mg_read_sid`，Esc 分层关闭）。搜索框只搜标题/编号/账号，旁边的「搜聊天正文 →」（`mg_go_body_search`）会把输入关键词带去「上下文洞察 → 会话与检索」的对话检索面板直接搜正文。
    * **分组跟随**（`groups`）：勾选会话 + 空间/关键词条件（手动排除优先），「手动切号时带上」与「积分接力时带上」独立开关；冲突策略（`pause` / `skip` / `keep_both` / `overwrite_clone`）与每组一起带过去的数据；支持圈内目标白名单 `allowed_target_uids`（非空时切到白名单外目标整组跳过、0 项、不触发暂停冲突，便于「部分账号圈」严格隔离；编辑器里显示「圈内隔离」提示并可点「解除圈内限制」立即保存清空）；右侧「看看会带哪些」0 写入预览，并可「现在就同步过去（不切账号）」。
    * **历史与恢复**（`history`）：列出全部 v3 批次与历史 v2 清单（含已撤销记录），支持指定任意批次先 `dry_run` 预览再撤销（界面显示「撤销」，文件移入 `recycle/` 可找回）；对「数据已迁但切号失败」的批次可点「仅重试切换」。
  - **左下角「设置」与初始引导（v1.5.0 引入，v1.5.1 增「通用」）**：侧栏底部齿轮按钮 `#openSettingsBtn` 打开设置弹窗，含 5 个页签（`data-sttab`）：
    * 「通用」（`general`，默认首个页签）：主题三选一（白天 `light` / 黑夜 `dark` / 跟随系统 `system`，点选立即生效并存本机浏览器 `localStorage["wbt-theme"]`，跟随系统监听 `matchMedia('(prefers-color-scheme: dark)')` 实时联动；统一控制器在 `app.js` 的 `window.WBTTheme` 与 `WBTBridge.getThemeState/setThemeMode`，顶栏 `#themeToggle` 与之双向同步，`?theme=light|dark` 仍可预览首屏且用户手选后优先生效；`<head>` 内联脚本防刷新闪白）、开机自启卡（`#stAutostartToggle`，读 `autostart_status` / 点切调 `autostart_set` 带 `enable` 布尔值；对已有常驻计划任务 `WorkBuddyToolbox-Web`/`WorkBuddyToolbox-Daemon` 执行 `/Change /ENABLE` 或 `/DISABLE`，不删任务、不结束当前运行实例、不写启动文件夹 VBS；结果不写 `config.json`）和「检查更新与一键更新」（`settings_check_update` 返回原字段加 `can_auto_update`/`commit_sha`；有新版且 `can_auto_update` 时显示 `#stDoUpdateBtn`「立即更新到 vX」→ 确认条 `#stDoUpdateConfirm` → `ui_action({action:'app_update_now', target_version})`；v1.6.5 起统一 zip 整包优先（`wb_update.download_repo_zip`：匿名先 codeload 再 zipball，有 Token 先带 Token 的 zipball 再 codeload，401/403/404 不提前 break；直连超时 18s 后回退系统代理），仅当 zip 下载/解压失败且本机有 `gh_runner` 时才回退 `gh` tree+blobs（私有仓库可读）；有/无 GitHub 账号一视同仁，同样经 `_verify_staging` 版本/编译校验（含 `wb_insights.py`）、白名单与 `_safe_rel_parts` 防穿越、备份与回滚）。CLI 只读对应 `... wb_toolbox.py check-update`（只读，返回 `current_version`/`latest_version`/`update_available`/`local_ahead`/`commit_sha`/`commit_message`）。注意：检查更新**只查询不改文件**，私有仓库读取依赖本机 `gh` 已登录（`gh` 通过 `APPDATA\GitHub CLI\hosts.yml` 读凭据，调用时需保留真实 `APPDATA`）。
    * 「签到与派猫」（`overview`）：`auto_checkin`、`travel_auto_enabled`、`travel_time`。
    * 「账号与接力」（`accounts`）、「上下文洞察」（`insights`）：占位说明 + 跳转链接，无开关。
    * 「对话迁移」（`migration`）：顶部「共享圈与临时切换」卡（一键重开共享向导、`share_new_account_policy` 新号默认策略、`lane_protect_minutes` 临时保护分钟数），下方为原 `mg_default_mode`、`mg_filter_local`、`mg_extras` 5 项、`mg_follow_switch`、`mg_follow_relay`、`mg_show_tech`、`ui_hide_client_card`、`ui_show_nav_counts`（v1.6.8 新增，默认关）、恢复默认值、重开新手引导。
    * v1.6.0 引导标记 `GUIDE_VERSION="1.6.0"`：首次使用或从 1.5.x 升级到 1.6.0 且未完成/未跳过 1.6.0 引导时自动弹新版 3 步「共享配置引导」（第 1 步选全部/部分账号×全部/空间/手挑对话或暂不共享；第 2 步确认自动规则开关、冲突处理、新号默认策略与首次补齐预览；第 3 步日常签到/派猫/时间、显示技术细节与临时保护时长）。完成调 `share_setup_apply`（`mark_guide_done:true`）写 `guide_done_version="1.6.0"`，「稍后再说」/Esc 写 `guide_snoozed_version="1.6.0"`；URL `?guide=1` 强弹、`?guide=0`/`?noguide=1` 禁弹。
  - **当用户要求「更新 / 升级 WorkBuddy 工具箱插件」（含粘贴设置页复制的更新说明）时**：先在插件源目录 `~/.workbuddy/plugins/marketplaces/workbuddy-plugins-local/workbuddy-toolbox` 跑 `check-update` 或直接查看远端 `plugin.json` 确认有新版本 → 在源目录执行 `git pull`（绕过本机失效代理 `HTTP_PROXY/HTTPS_PROXY` 直连 GitHub、用 `gh auth git-credential`，先 `git status` 确认无冲突未提交改动，**绝不 `reset --hard` 或强推**）→ 跑官方 `validate_plugin.py` 与 `register_plugin.py` 同步 marketplace，再把 `cache/workbuddy-plugins-local/workbuddy-toolbox/<新版本>` 复制同步并更新 `installed_plugins.json` 的 `version`/`installPath`（保留旧版本目录）→ 用 PowerShell `Stop-ScheduledTask`/`Start-ScheduledTask` 平滑重启 `WorkBuddyToolbox-Web` 与 `WorkBuddyToolbox-Daemon`（不在 Bash 调 `schtasks.exe`、不重启 WorkBuddy 桌面客户端）→ 确认 `http://127.0.0.1:8765/api/health` 为新版本。**全程不得改动用户 `~/.workbuddy/toolbox/config.json`、账号快照与会话数据**。
- 当用户要“打开工具箱 / 界面 / 面板 / 点按钮操作”时：
  1. 运行 `... wb_toolbox.py ui start`（已运行会直接返回 `url`），取 `http://127.0.0.1:8765/`。
  2. 调用 `present_files` 打开该 URL，并用一句话说明四页能做什么。
- 界面**不要求 WorkBuddy 客户端正在运行**：查看积分/用量/对话、签到、绑定账号、迁移对话均可用；客户端在运行时切换账号会关闭并重启它（当前会话中断），未运行时仅写入目标登录态、下次打开即生效；侧栏提供「启动 WorkBuddy」按钮。
- 所有按钮自带确认弹窗与结果提示，操作后自动刷新，每 30 秒也会刷新（页面隐藏时暂停，回到前台立即补一次；请求带序号与发起页面，切页后旧响应不覆盖新页面）；界面只监听 `127.0.0.1`，API 需页面令牌并校验 Host/Origin。
- 账号卡四态：`ok`（读取成功）/ `failed`（读取失败）/ `unauthorized`（已确认未授权）/ `unchecked`（暂未检查）；失败/未授权卡有「重试此账号」（`accounts probe`）与「重新登录此账号」（OAuth 弹窗，见第 2 节）；「上次读到」的积分与上次成功时间单独展示，不掩盖本轮失败。切换账号时提示条按阶段实时显示（排队 → 关闭客户端 → 写入登录态 → 启动客户端 → 等待确认），后台报错立刻回显；「停止等待」只停止轮询、不代表回滚；接力时「对话已迁移」与「账号已切换」分开显示。总览页「汇总口径」注明积分来自官方接口、本机用量来自本地会话日志，两者不可直接相加。
- 维护：`ui status` 查看，`ui stop` 停止，`ui start --port 8765` 前台手动启动（仅在任务未运行时使用）；长期自启由两个计划任务负责，旧 `ui autostart on/off` 写启动文件夹 VBS 的方式已弃用，不要再执行以免重复拉起；`dashboard` 仍可生成只读单文件快照。
- 其他回复保持**简洁明了**：关键数字用短表格或要点列出，不要直接粘贴大段 JSON。

## 0.1 省心共享、状态面板与临时车道（v1.6.0）

- 新增独立引擎 `scripts/wb_share.py`（只读写 `~/.workbuddy/toolbox/share-state.json` 与 `session-lane.json` 两个附属文件；`config.json` 只通过 `wb_toolbox` 合并 `config_patch` 后写入，绝不产生双写冲突）。
- 顶栏常驻「同步状态胶囊」`#wbSyncPill`（在 `index.html` `#wbSyncPillMount` 中，任何页面可见）：绿「同步正常」/ 琥珀「差 N 篇」/ 蓝紫「临时保护中」/ 灰「未开共享」。点击滑出右侧「同步与接力中心」抽屉（`window.WBTSharePanel.openDrawer('sync'|'relay'|'rules')`）：会话同步（各成员进度、缺失标题、一键补齐、同步策略到新增账号、临时车道卡）、积分接力（只读状态与池顺序，设置跳「账号与接力」`#relayCard`）、自动生成的规则（摘要 + 跳「分组跟随」编辑）。
- 【对话迁移】顶部「共享与同步总览」横幅（`window.WBTSharePanel` 渲染）：已配置共享圈时显示各成员覆盖进度条、一键补齐差异、「同步策略到新增账号」与「调整共享范围」；未配置时只显示一条可关闭的纤细提示条（localStorage `wbt-share-banner-closed` 记忆），不挤压工作台。
- 同步策略到新增账号（三入口：横幅按钮、新账号提示条「同步给它/暂不处理」、账号与接力页未入圈账号卡「同步策略到它」）：
  - 圈成员 `account_uids` 与池来源 `pool_owner_uids` 分离：`contribute_own=False`（默认）只让新号接收圈内对话，**不**把它自己的本地私有对话外传给圈；`contribute_own=True` 才把它的对话也纳入共享池。
  - 新号默认策略 `share_new_account_policy`：`ask`（默认，面板提示条提醒，确认后一键继承）、`auto`（`accounts bind` 成功后自动把新号加入当前共享圈并按 `contribute_own=False` 补齐，绑定本身永不因继承失败而失败）、`none`（保持独立：不自动加入也不弹新号提示条，仍可随时手动「同步策略到它」）。
- 覆盖口径按**逻辑家族（`lid_by_sid`）**而非裸会话 sid 判定：复制副本生成新会话 ID 也视为同一家族已拥有，首次补齐后 `share_status.missing_total` 真实归零；补齐用 `execute_transfer` `mode="copy"` 生成普通批次，可在「历史与恢复」里撤销，只搬数据不切登录不重启客户端。圈外（非 `pool_owner_uids`）账号的私有对话不会被抓进共享范围。
- **临时车道（手动跳顺位保护）**：存储于 `session-lane.json`（独立于 `config.json`）。
  - 触发：`accounts switch <非全局默认下一站账号>`（含 Web 切号弹窗勾选「开启临时接管保护」）在**切号写登录态成功后**自动激活；CLI 加 `--no-lane` 关闭本次保护、`--lane-minutes N` 指定分钟（5–240）。切到全局默认下一站或点「回到全局顺位」（`lane_return_global`）立即归位清空；到达 `protect_until`（默认 `lane_protect_minutes=30` 分钟）读取时自动过期归位。
  - 效果（只作用于临时层，长期配置与池排序 0 改动）：
    1. 保护期内 `_auto_relay_step` 低余额自动值守让位，只更新 `relay_auto_state` 为 `paused_by_lane` 提醒、绝不关客户端（每 60 秒节流写一次状态）。
    2. 手动 `relay now` / `_relay_handoff_core` 未显式指定 `--to` 时下一跳以当前 `anchor_uid` 向后顺延并跳过 `skipped_uids`（剩余候选均已跳过则返回 `LANE_STAY` 驻守当前号，绝不回弹到 #1）；接力成功后 `anchor_uid` 更新为新目标、截止时间不变。显式指定 `--to` 时完全尊重用户指定。
    3. `lane_return_global` 一键回到全局顺位；已复制的对话副本保留不撤回。若用户希望长期改变接力习惯，引导其在「设置」里显式修改，不自动把临时跳过写进全局配置。
- 程序化操作走 `ui_action`（需用户明确确认后执行写操作）：`share_setup_apply`（`settings:{scope_mode,account_uids,content_mode,spaces,session_ids,follow_switch,follow_relay,keep_both,initial_fill,new_account_policy}`、`habits:{auto_checkin,travel_auto_enabled,travel_time,mg_show_tech,lane_protect_minutes}`、`mark_guide_done`）、`share_fill_now`（可选 `to_uids` 或 `pair_from_uid`+`pair_to_uid`）、`share_inherit_apply`（`target_uids`、`contribute_own`、`fill_now`）、`share_dismiss_hint`（`uids`）、`lane_return_global`、`lane_set_protect`（`minutes`）、只读 `share_status`。`ui_state` 在 `data.share_status` 与 `data.share_lane` 下发最新快照。设置项 `share_new_account_policy` 与 `lane_protect_minutes` 也可通过 `settings set --json` 修改。


## 0.2 v1.6.1 开机自启开关、真正一键更新与界面收敛（补充契约）

- 版本 `VERSION="1.6.1"`，但 `GUIDE_VERSION` **保持 `"1.6.0"`**（1.6.0 配过/跳过引导的用户升级 1.6.1 不会再弹引导）。
- 后端新 action（`ui_action` / `/api/action`）：
  - `autostart_status`（只读）→ `{ok:true, autostart:{enabled,available,summary,tasks}}`。
  - `autostart_set`（写）→ 参数 `{enable: true|false}`（必须布尔），返回 `{ok:true, autostart:{...}, report}`。对已存在的 `WorkBuddyToolbox-Web` / `WorkBuddyToolbox-Daemon`（及存在的 `WorkBuddyToolbox-AutoCheckin`）计划任务执行 `/Change /ENABLE` 或 `/DISABLE`；关闭不会中断当前正在运行的 Web/Daemon；`enable=true` 时若核心任务（Web/Daemon）不存在，会自动用 `/Create ... /SC ONLOGON /F` 注册（Web 跑 `serve --port 8765 --quiet`，Daemon 跑 `daemon --silent --delay 45`）；绝不执行 `/Delete` `/Run` `/End`（UI 开关层）。`ui_state` 也下发 `data.autostart`（120 秒缓存 + SWR：过期有旧值立即返回并后台单飞刷新；`_autostart_status_real` 内 3 个 `schtasks /Query` 用 ThreadPoolExecutor 并行，避免同步阻塞 `/api/state`）。
  - `app_update_now`（写）→ 参数 `{target_version: "x.y.z"}`。只允许升级到**严格高于当前 `VERSION`** 的版本（拒绝降级与同版本覆盖）；服务端在线复核 GitHub 私有仓库远端版本后，调 `scripts/wb_update.py` 通过 `gh api`（带用户 gh 登录态，私有仓库无需公开）下载 Git tree 白名单文件并逐个校验 Git blob SHA-1、路径防穿越、`py_compile` 与 `plugin.json` 版本核对；全部通过后先备份旧文件到 `~/.workbuddy/toolbox/update_backups/`（保留最近 5 份）再单文件原子覆盖（不动 `docs/`、`.git` 与清单外本地文件），同步 `cache/<新版本>`、`installed_plugins.json`、`marketplace.json`，随后由独立子进程延迟平滑重启 `WorkBuddyToolbox-Daemon` 与 `WorkBuddyToolbox-Web`（**绝不重启 WorkBuddy 桌面客户端**），返回 `{ok:true, restarting:true, version, files_written, backup_dir}`。前端收到后轮询 `/api/health` 到新版本号再 `location.reload()`。
  - 若 AI 接到「手动帮用户升级工具箱」的任务，也可按安全更新流程手动执行（拉代码 → validate → 缓存/清单同步 → 用计划任务重启两个本地服务）；界面一键更新失败时会自动回滚已写文件或保留备份目录供回滚。
- 总览「用量趋势」为单张全宽图 + `#usageModeSeg` 胶囊切换（积分/Token），带网格刻度与合计/日均/峰值摘要；总览 `.conv-row` 点击经 `openInInsights` 显式 `setInsTab('sessions')` 并强制 `loadInsights()`（修复 localStorage 记住 charts 或 `!changed` 时不刷新导致跳错页的问题）；洞察 Token 构成带 Y 轴网格与占比图例、上下文构成图例列对齐。
- 新增设置键 `default_stats_days`（`7/14/30`，默认 `30`）：`settings_save` / `settings set --json` 白名单支持，非法值报 `BAD_REQUEST`；设置「通用」页 `#stDefaultDaysSeg` 点选即自动调用 `settings_save({default_stats_days})` 保存，保存后派发 `wbt-settings-saved` 事件让总览立即应用。总览 `loadState` 在未手动切过范围且未带 `?days=` 时采用 `config.default_stats_days`（旧的永久 `localStorage["wbt-days"]` 已弃用清除），点击 `#daysSeg` 立即调 `renderDaysUi` 更新高亮与 `#dataSrcNote` 并用 `AbortController` 取消上次未完成请求；手动点刷新按钮走 `loadState({force:true, refresh:true})`（`/api/state?days=N&refresh=1` 强制刷新远程积分与本地文件缓存）。性能实现（v1.6.3 优化）：`_transcript_token_records` 按 `(mtime_ns,size)` 缓存 JSONL `rawUsage` 元组；`_find_transcripts` 有 15s 全量文件名→路径索引缓存（缺失目标且缓存 >4s 时重扫）；`_transcript_brief` 按 `(mtime_ns,size)`+inode 缓存并支持追加 seek 增量解析（只处理完整 `\n` 结尾行）；`_REMOTE_FULL_CACHE` 远程积分/签到快照 45s TTL 与 `days` 解耦，过期 SWR 立即返旧值后台单飞刷新（`_REMOTE_REFRESH_LOCK`），`_collect_remote_account_items` 多账号并行网络请求（≤6 线程）后由主线程串行 `mark_account_auth`；`ui_state` 用 `_STATE_CACHE_BY_DAYS` 做 per-days 10s 并存缓存，`skip_cache=True`（`local=1`）只跳过本次读取不清全局缓存，`force_refresh=True` 只清本地缓存并传 `force_remote=True` 同步刷远程、不再清 `_TRANSCRIPT_CACHE`；`ui_state` 不在 `_STATE_LOCK` 内做慢构建；`wb_insights` 的 `ensure_index_async` 用 `_has_pending_cached`（5s TTL）避免反复全量扫盘 stat，`wb_insights.query` 包装缓存按 `_QUERY_EPOCH + 今日日期 + 全部筛选参数` 键缓存（`sync_index` 数据变更时递增 epoch 并清缓存，命中时浅拷贝并实时刷新 `index` 进度字段）。前端 `loadState` 数据签名（剔除 `generated_at`）未变时跳过重绘，切天数/切回标签页不再强制 `local=1`。
- 左下角版本徽标：`ui_state.update_badge` 由后台守护线程每 30 分钟只读跑一次 `check_update_payload`（`ui_state` 只读内存快照零阻塞；`settings_check_update` 手动检查成功也同步刷新它）。`settings.js` 的 `renderVerBadge` 在 `#verLbl` 上切换 `.has-update` 渲染「↓ vX.Y.Z 更新」品牌徽标；点击版本号走 `jumpToUpdateSettings()`（打开 `WBTSettings.openSettings('general')`、滚动高亮 `.st-update-card` 并自动 `runCheckUpdate()`）。
- 「合并相同对话」（默认勾选，v1.6.2 智能规则；v1.6.4 标签改名「源本」）：`wb_insights.query` 通过 `_attach_family_info` 只读 `lineage.db` 与缓存 `seq_json`/`content_hash`（5s TTL，不重读 JSONL），给 `d.sessions` 每项附加旧字段 `lid`、`is_clone`、`origin_sid`、`is_owner` 以及新字段 `merge_key`（非空才并入同组，`""` 表示不合并）、`merge_rep_sid`（代表卡 sid）、`merge_owner_label`（`"源本"` / `"相同分支"` / `""`）、`copy_state`（`origin` / `pure_copy` / `diverged` / `normal`）。规则：副本相对源本 `Identical`/`Behind`（纯拷贝，含副本未动而源本继续聊）并入源本组（`merge_key = lid`，`merge_rep_sid` = 源本 sid）；`Ahead`/`Diverge`/`Unknown`（副本自己聊出了新内容）绝不并入源本组（只与内容完全相同的其它分叉副本按 `mk_branch_<lid>_<hash>` 合并为「相同分支」，否则独立成卡）；组内可见成员 <2 时不合并。前端 `#insMergeDup`（默认 true，`?ins_merge=0` 可关）优先按 `merge_key` 分组（仅 `merge_key === undefined` 时回退旧 `lid` 逻辑），按 `merge_rep_sid` 选代表卡，渲染「源本」标签与「展开 N 个副本」/「收起副本」按钮；点卡片「副本与来源」可打开「对话详情」抽屉查看 `copy_records` 复制记录与「复制自 <账号>」标签。
- 「对话详情」抽屉（passport，`app.js` `renderPassport`）：`wb_lineage.passport` 顶层新增 `copy_records`（`{sid, from_sid, from_label, to_label, to_uid, ts, ts_text, note}`，按时间倒序最多 20 条、同一副本去重），成员新增 `from_label`、`copy_note`。抽屉「关系结论」（`passportRelSummary`，`.mg-pp-rel b`）用人话说明（如「内容完全相同」「1 份更全，另 N 份是它的早期拷贝」「内容已分叉（各有新对话）」），版本组标题区分为「原始版本 / 内容完全一致 ×N / 单独分支（内容与其它份不同）」；「对比两份内容」区只有 `#ppCmpA`/`#ppCmpB` 下拉与单个「对比差异」按钮（旧 6 个裸结论按钮 `.mg-pp-pair-chips` 已删除），对比结果同时写入抽屉内联 `#ppCmpResult` 与差异弹窗（状态标签文案为「完全相同 / 一多一少 / 各有新内容」）。账号池 4 个账号时 `#poolGrid` 加 `.pool-grid-4` 一行 4 列，卡片高 `H=204px`、行距 `12px`、`max-height:428px`（完整显示 2 行 6 卡，第 7 卡不露头），按钮类名 `.pool-switch-btn`（实心主按钮「切换到此账号」）/ `.pool-current-btn`（「当前登录中」禁用胶囊）/ `.pool-remove-btn`（次级「移除」）。
- 界面收敛：洞察「会话」为 `#insCards` 内滚动 + 底部固定分页栏 `#insPager`（`INS.page`/`INS.pageSize` 前端切片分页，`INS.sid` 聚焦自动定位页）；`#insSkills/#insTools/#insCmds` 设 `max-height` 内滚动；`#poolGrid` 最多展示 6 卡（2 行）超出的内滚动；横幅成员行固定网格列对齐；跳转入口统一胶囊样式。

## 0.3 v1.6.4 切号提速（先确认→单次预检→自动切换）、域名修复与「源本」标签

- **切号根因修复（重要）**：WorkBuddy 5.13.x 客户端原生刷新走 `https://www.workbuddy.cn` 并携带 `X-Domain`（国内版 `www.workbuddy.cn`），`auth.domain` 也是 `www.workbuddy.cn`。旧版工具箱预检打到 `https://copilot.tencent.com` 且不传 `X-Domain`、OAuth `cn` 走 `www.codebuddy.cn` 且不传 `X-Domain`，导致快照 `domain` 变成 `www.codebuddy.cn`、缺 `sessionState`；客户端启动后在 `www.workbuddy.cn` 调业务接口收到 401 → 触发强制刷新也在 `www.workbuddy.cn` 401 → 客户端主动登出并调用 `/auth/logout` 撤销会话（表现为「切换后过一会儿被踢出来」）。
  - v1.6.4 起 `_probe_snapshot_refresh` 国内版固定走 `https://www.workbuddy.cn/v2/plugin/auth/token/refresh` + `X-Domain: www.workbuddy.cn`（AI 版走 `https://www.workbuddy.ai` + 对应 `X-Domain`），并合并服务端返回的 `domain`/`sessionState`/`scope` 等字段（国内版归一为 `www.workbuddy.cn`、移除残留旧 `endpoint`）；旧 `codebuddy.cn` 快照若不能被 `www.workbuddy.cn` 接受，会在关客户端前返回 `SNAPSHOT_EXPIRED` 安全拦截，引导重新登录即可。
  - OAuth `OAUTH_SPECS["cn"]` 改为 `https://www.workbuddy.cn`（`default_domain`/`domain_header` = `www.workbuddy.cn`），`oauth_start`/`oauth_poll` 请求携带 `X-Domain`，快照保留 `scope`/`sessionState`。
- **先确认后预检、全程只预检一次**：Web 切号不再先调 `groups_switch_preview` 才弹确认框；点击「切换到此账号」立即弹确认（含「按分组规则随迁会话」勾选，默认读 `mg_follow_switch`）。用户确认后调 `action:"switch"`，后端依次做 ① 在线令牌预检（`_probe_snapshot_refresh` 一次，双令牌用 `AUTH_HELPER_JS` 的 `batch` 操作单次 Electron 助手进程封装）→ ② 分组计划与 `pause` 冲突预检 → 通过后把预检后快照 `SHA-256`（`--precheck-sha`）传给 worker；worker 关闭客户端、执行分组随迁后，`_apply_switch(..., skip_precheck=sha匹配)` 哈希一致则**不再二次在线刷新令牌**，哈希若变才兜底重检。Web 启动 worker 延迟由 2.5s 降到 1.2s；预检/启动失败提示条常驻显示。
- **「源本」标签**：洞察合并代表卡的 `merge_owner_label` 与前端兜底标签由「原主人」改为「源本」（分组 key 与合并规则不变）。
- `VERSION="1.6.4"`，`GUIDE_VERSION` 仍为 `"1.6.0"`（不弹新手引导）。

## 0.4 v1.6.5 检索合并、总览源本优先与自然落位高亮、全布局一键更新与凭据时效

- `VERSION="1.6.5"`，`GUIDE_VERSION` 仍为 `"1.6.0"`（不弹新手引导）。
- **对话检索「合并相同对话」**：`index.html` 检索面板新增 `#insMsgMerge`（默认勾选，`localStorage["wbt-ins-msg-merge"]` 记忆，`merge=1/0` 传给 `/api/insights/search`）。`wb_insights.search_messages(..., merge_dup=True)` 在候选池（最多 `max(limit*5, 200)` 个会话）上调用 `_attach_family_info`，优先按非空 `merge_key` 分组，血缘未覆盖时以「同标题 + 同命中数 + ≥24 字片段完全一致」的 `cs:` 签名保守兜底（`--sid` 单会话检索不做内容签名兜底）；代表卡用 `_pick_search_group_rep` 源本优先（`merge_rep_sid` → `is_owner`/`origin_sid` → 非克隆），其余成员放 `copies`（带各自 `matches`），返回 `merge_dup`、`sessions_total`（原始命中会话数）、`merged_sessions_total`（合并组数），`limit` 作用于合并后结果。前端 `#insMsgResults` 渲染「源本 / 相同分支 / 合并代表」徽章与 `data-msg-copies`「展开 N 个副本」本地展开按钮（用 `INS.msgExpanded` 缓存，不重复发请求）。CLI `search` 新增 `--merge`。
- **总览「对话」卡源本优先与用户名**：`_build_ui_state` 新增 `data.conv_pool = _overview_conv_pool(labels)`（`recent` / `top` 两个候选池，并集统一跑 `_attach_family_info` 与 `fam_size` 家族计数并补齐缺失源本）。`recent` 排序与显示时间用 `messages` 最大消息时间 `sort_ts`（纯拷贝与源本秒级一致，避免副本 DB `updated_at` 被迁移批次时间刷新插队），两个列表卡片都带 `account` 用户名、`merge_owner_label`「源本」标签和「含 N 副本」标签，并受顶部 `state.scope` 账号范围过滤（`scope=all` 用跨账号候选池，单账号 `scope=<uid>` 过滤 `s.uid`）。
- **跳转不置顶 + 浅紫动态环绕**：`wb_insights._query_impl` 对 `sid` 不再执行 `[fcard] + ...` 置顶，命中筛选结果时保留其真实排序索引（超出 `limit` 截断则附在切片后），不在当前筛选范围时用 `focus_rows` 补 `focus=true, out_of_scope=true` 卡并按当前 `sort` 键排序插入。前端 `openInInsights` 照旧用 `INS.focus` 定位 `paginateList` 所在页（若是折叠副本自动展开该家族）、滚动并加 `.ins-card.focus`；手动点其它卡片会把 `.focus`/`INS.sid` 切到被点卡并设 `_autoPageSid` 防止后台刷新拉回旧页。`.ins-card.focus` 改为浅紫色流光环绕（`conic-gradient` + `@property --wbt-focus-angle` 旋转、`mask-composite` 空心环、`insFocusHalo` 呼吸外发光，替代原绿色 `--brand` 边框）。
- **一键更新全布局与免账号修复**：
  - `_app_update_paths` 识别三种真实路径：插件市场源目录、`plugins/cache/.../<ver>` 运行目录（回指市场源目录并把运行缓存目录放入 `extra_dirs` 一并覆盖）、standalone 独立工具根目录 `<TargetDir>/scripts/wb_toolbox.py`（`layout="standalone"`，`src_dir` 为 `<TargetDir>`，绝不误写 `<AppData>/Local` 或 `<user>/cache`）。同时把 `installed_plugins.json` 的 `installPath`、默认市场源目录、默认 `%LOCALAPPDATA%/WorkBuddyToolbox`（存在时）以 `(path, layout)` 形式加入 `extra_dirs` 同步更新。
  - `wb_update.install_from_github`：所有用户优先 zip 整包下载，失败才用 `gh_runner` 兜底；支持 `layout` 和 `extra_dirs`（每项可传 `(dir, layout)` 元组），通过 `_target_rel` 把 standalone 的 `skills/workbuddy-toolbox/*` 映射到根目录（`install.ps1` 不写入 standalone 根），写 `.toolbox-version` 并清理目标 scripts `__pycache__`。每个目标目录独立备份到 `update_backups`、失败整体回滚；只有存在合法插件市场目录（`plugins` + `marketplaces/workbuddy-plugins-local`）时才 `_sync_cache_and_meta` 生成 `cache/<新版本>` 并更新 `installed_plugins.json` / `marketplace.json`。
  - `_schedule_post_update_restart`：子进程先 `schtasks` 平滑重启存在的任务，再轮询 `/api/health` 15s；若未装计划任务或版本未变，读取 `/api/health` 的 `app=="workbuddy-toolbox-ui"` 与 `pid` 用 `taskkill /PID <pid> /F`（绝不加 `/T`）结束旧 serve 并以 `pythonw <当前 script_path> serve --port <port> --quiet` detached 重启；未由任务托管的 `daemon_pid` 也同步重启。
  - 下载/安装阶段通过 `_UPDATE_STAGE` 写入，`/api/health` 附带 `update_stage`（仅在 `_UPDATE_APPLY_LOCK` 持有时非空），`settings.js` 每 1.5s 轮询显示阶段文案；下载压缩包公网传输视网络约 20~120 秒。`_ui_app_update_now` 还会尝试读取 `gh auth token`（未登录静默忽略）作为 zipball Token。`settings.js` 的 `buildUpdatePrompt` 也已改为同时兼容独立工具与插件布局、不强制 `gh`。
- **凭据持久化与 401 结论（已核实）**：绑定凭据以 `$wbEncrypted` 信封持久保存在 `~/.workbuddy/toolbox/accounts/<uid>.info`（切走时 `pre-switch sync` 回写客户端最新 `.info`）；实测 `expiresIn=2419200`（AT 28 天）、`refreshExpiresIn≈2591999`（RT 30 天），RT 一次性轮换。后台积分查询只解密 AT 不消费 RT；切号前 `_probe_snapshot_refresh` 在 `www.workbuddy.cn` 带 `X-Domain` 刷新并写回。超过约 30 天未用、他处刷新轮换旧 RT、旧 `codebuddy.cn` 域 RT 不被新网关接受时返回 401 → 预检 `SNAPSHOT_EXPIRED` 在关客户端前安全拦截；非切换场景的积分接口 401 会标 `AUTH_REJECTED`（`needs_relogin`），引导「重新登录此账号」。

## 0.5 v1.6.6 安全加固、自启统一与软删过滤（补充契约）

- `VERSION="1.6.6"`，`GUIDE_VERSION` 仍为 `"1.6.0"`。
- **回滚安全边界（#1）**：传 `manifest` 路径回滚时，`_assert_manifest_path_allowed` 强制要求 realpath 位于 `backups_dir()` 根下且文件名为 `migrate-*.json`（任意其它目录的 JSON 一律拒绝）。带 `version>=3` 或 `op_id` 但 `op_batch` 无记录的清单拒绝走 legacy。`_rollback_legacy` 仅允许移动模式（`mode` 非 copy），且每个 `sid` 必须在回填前已存在于 `lineage_event`（`event_key=manifest:<basename>:<sid>:move` 且 `from_uid`/`to_uid` 与清单一致），否则整批拒绝（`MANIFEST_ITEM_UNVERIFIED`）；`_restore_memory_connectors` 的 `target_file` 仅允许 `workbuddy_root()/memory` 或 `connectors` 内、`backup` 仅允许 `backups_dir()` 内，`committed_ts` 晚于清单文件 mtime 或当前时间时回退用文件 mtime；`cloud_mapping` 的 `name` 仅允许 `edge-sync-mapping*.db` 纯文件名。
- **切号并发与失败恢复（#2 #3）**：`_switch_worker` 外层持有命名互斥锁 `Local\WorkBuddyToolbox_Switch_Worker`（120s 超时，未取到返回 `SWITCH_BUSY` 且不关客户端）后调 `_switch_worker_locked`；关键副作用步骤（杀客户端、分组随迁、写 `.info` 凭据、拉起客户端）前用 `ensure_current()` 检查 `switch-state.json` 的 `id` 是否仍为自身 `op_id`，发现被新切号取代立即自废退出。本 worker 杀掉客户端后任何失败路径都会经 `fail()` → `relaunch_client_after_failure()` 尝试自动重新打开 WorkBuddy（未改动原登录态），被取代退出时不干扰新 worker。
- **迁移预检与收尾（#4 #5）**：「没有需要写入的新内容/全部已存在跳过」不再放进 `block_reasons`（只记 `warnings`，`plan.blocked=False`），`strict=True` 时正常返回 `ok=True, copied=0` 不抛 `PRECHECK_BLOCKED`；`workbuddy.db` COMMIT 后的 manifest 写盘与 `op_batch` 更新失败只记 warnings 不抛异常。准备阶段异常回滚会原地丢弃未提交暂存文件，并用 `_purge_uncommitted_aliases` 清理本批新建但未落库的 `family_alias`；`execute_transfer` 顺带清理隔离区 `recycle/quarantine-staging` 中超过 7 天的 `.tmp` 与 `.wbt-stagedir-*` 垃圾。
- **自启统一（#6）**：`cmd_autostart install/uninstall/status` 与面板开关统一走 `_ui_autostart_set` 与 `_autostart_status_real`（同一套 `WorkBuddyToolbox-Web` + `WorkBuddyToolbox-Daemon` 计划任务）。`install` 会清理遗留 `WorkBuddyToolbox-AutoCheckin` 与启动文件夹 VBS，不再调用 `_stop_daemon()` 杀守护进程；`uninstall` 禁用双任务自启并清理遗留项，当前运行服务不中断；补建任务用 PowerShell `Register-ScheduledTask`（`-AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)`，失败回退 `schtasks /SC ONLOGON`），`install.ps1` 同步允许电池供电与不限执行时长。
- **软删会话默认排除（#7）**：`wb_insights.query` 的会话卡片列表（`sessions` / `sessions_total`）和 `search_messages` 默认排除 `workbuddy.db` 中 `deleted_at` 软删的会话（积分/Token 历史总消耗 KPI 与趋势仍保留，保证账目准确；`include_deleted=True` 或 HTTP `include_deleted=1` 可显式包含）。`_query_impl` 超出 `limit` 补入的聚焦卡也会按当前 `sort` 重排。
- **归档与删除状态区分及归档隐藏开关**：WorkBuddy 归档写 `sessions.status='archived'`（`deleted_at` 仍为空/`-1`），删除写正时间戳 `deleted_at`，两者互不覆盖。会话卡工具条在「合并相同对话」后提供「隐藏归档会话」（`#insHideArchived`，默认勾选，`localStorage` 视图记忆、`?ins_hide_archived=0` 可关），「对话检索」在「合并相同对话」后另有独立 `#insMsgHideArchived`（默认勾选，`localStorage["wbt-ins-msg-hide-archived"]` 记忆）。后端 `query(..., hide_archived=True)` 与 `search_messages(..., hide_archived=True)` 默认隐藏归档；HTTP 支持 `hide_archived=0` 或 `include_archived=1`，查询缓存键包含 `_session_state_sig()`（客户端内归档/取消归档后下次刷新即生效，无需重建索引）。明确 `sid` 定位（总览跳洞察、`search --sid`）允许显示归档目标并在卡片标注「已归档」，但软删仍需 `include_deleted`；源本被隐藏时合并组代表从可见成员中选出并标「合并代表」，不冒充「源本」。CLI `search` 默认隐藏归档并排除软删，新增 `--include-archived` 与 `--include-deleted`。迁移/共享池与历史 KPI 口径不变（归档不等于删除）。
- **Web 安全与子进程化（#8 #9 #10）**：`_send` 统一返回 `X-Frame-Options: DENY` 与 `Content-Security-Policy: frame-ancestors 'none'`，`do_GET` 对 `Sec-Fetch-Dest: iframe/frame/object/embed` 返回 403。`_run_cli_json` 改为 `subprocess.run` 独立子进程执行 CLI（`CREATE_NO_WINDOW`、默认 600s 超时返回 `CLI_TIMEOUT`），不再共用进程内 `sys.stdout` 重定向与全局 `UI_CLI_LOCK`。`wb_update.install_from_github` 在同步插件缓存与元数据前备份 `installed_plugins.json` / `marketplace.json` 原始字节并记录新建 `cache/<ver>` 目录，后续任一步骤失败时一并回滚 JSON、删除半成品新缓存目录并回滚源文件。

## 0.6 v1.6.7 展开态色阶边轨与标签统一（补充契约）

- `VERSION="1.6.7"`，`GUIDE_VERSION` 仍为 `"1.6.0"`。归档隐藏开关契约见 0.5 节（本版正式并入发布）。
- **方案 B（色阶边轨 + 序号，仅展开态生效）**：
  - 【会话】卡片（`insCardHtml` + `renderInsights`）：`renderSlice` 给展开副本传 `__dupChild: true, __dupIdx: di + 1`；展开的代表卡加 `.ins-fam-rep`，副本卡加 `.ins-dup-child.ins-fam-copy`；收起时代表卡回到普通 `.ins-card`（1px 灰框、无左色轨），保留紫色源本标签。平铺网格顺序不变。
  - 【对话检索】（`renderMsgResults`）：展开且 `copyCount > 0` 的代表结果加 `.msg-res.is-fam-rep`，内部副本为 `.msg-copy-item.is-fam-copy`；`.msg-copies` 容器为透明无边框（不再套灰底紫虚线框与旧标题行），副本卡片直接排列在代表卡内。
  - **左色轨用 `::before` 伪元素绘制**（`left:0` 宽 4px/3px），不用 `box-shadow: inset`（避免被 hover 阴影、`insFocusHalo` 动画覆盖）；紫色聚焦环绕继续用 `.ins-card.focus::after`（`inset:-4px`），二者互不冲突、可同时显示。
  - 边框色阶变量 `--oa-border / --oa-border-soft / --oa-strong / --oa-wash / --oa-ink / --oa-pill / --oa-line` 在 `app.css` 的 `:root`（浅色）与 `[data-theme=dark]`（深色）分别定义；`.ins-card.ins-fam-rep.open` 用 `--oa-border`、`.ins-card.ins-fam-copy.open` 必须保持 `--oa-border-soft`（浅一档，不可写成同一颜色）。
- **标签统一与警告色分离**：
  - `.ins-owner-tag`（会话卡片代表标签）改为与 `.msg-owner-badge`（检索）一致的紫色（浅色 `#6d4fd0` / 深色 `#d6c7ff`），和总览 `.conv-owner-tag` 三处统一；不再使用青绿 `--brand-soft`。
  - `.ins-copy-tag` 与 `.msg-copy-head .msg-copy-label` 统一为独立暖橙描边胶囊（`var(--oa-ink)` / `var(--oa-pill)` / `var(--oa-line)`），文案带序号 `副本 1`、`副本 2`…（`font-variant-numeric: tabular-nums`），**不再带 `.tag.warn`**，与「压缩 N 次 / 异常」警告标签明确区分。
  - 展开态的「收起副本」按钮（`.ins-fam-toggle.is-on` / `.msg-copies-btn.is-on`）同步使用暖橙胶囊色。

## 0.7 v1.6.8 内嵌胶囊短轨、聚焦一次性化、自启真实检测与界面间距修复（补充契约）

- `VERSION="1.6.8"`，`GUIDE_VERSION` 仍为 `"1.6.0"`（不弹新手引导）。本节方案 A 取代 0.6 节的方案 B 边轨实现（标签颜色/文案规则不变）。
- **方案 A（内嵌胶囊短轨）**：废弃旧方案 B 的 `1.5px` 边框、`padding-left:17px` 与 `left:0` 通长伪元素色柱（窄柱 `border-radius:12px` 会被 CSS 圆角重叠压缩规则压成 4px/3px 并穿出外框圆角）。
  - 【会话】`.ins-card.ins-fam-rep`（展开副本组代表卡）与 `.ins-card.ins-fam-copy`（副本卡）统一 `border: 1px solid` 与 `padding: 14px 15px`（与普通卡完全一致，文字左沿均在 `16px`，展开/收起零跳动）；外框色阶源本 `var(--oa-border)`、副本 `var(--oa-border-soft)`；`::before` 统一为内嵌圆头胶囊：`left:6px; top:15px; bottom:15px; width:3px; border-radius:999px`，源本背景 `var(--oa-strong)`、副本背景 `var(--oa-border)`。
  - 【对话检索】`.msg-res.is-fam-rep` 统一 `border:1px solid var(--oa-border); padding:10px 12px`；`.msg-copies .msg-copy-item.is-fam-copy` 统一 `border:1px solid var(--oa-border-soft); padding:9px 12px; border-radius:10px`（文字左沿统一 `13px`）；二者 `::before` 均为 `left:4px; width:3px; border-radius:999px`（代表卡 `top/bottom:10px`、`--oa-strong`；副本 `top/bottom:9px`、`--oa-border`）。
  - `.ins-card.focus` 选择器扩展为含 `.ins-card.open.focus`、`.ins-card.ins-fam-rep.open.focus`、`.ins-card.ins-fam-copy.open.focus` 等高特异性组合，压过展开态橙色 `border-color`，聚焦紫环亮起时卡片自身边框也是紫色，不再「外紫环里橙框」。
- **聚焦定位一次性化（紫环保留至手动收起）**：
  - `INS.sid` 仅作**后端一次性定位参数**：仅由 `openInInsights(sid)` 与首次打开带 `?sid=` URL 设置（供本次 `/api/insights?sid=` 带回归档/超 limit 目标卡）；在 `renderInsights` 定位消费成功（或未找到报错）后立即清空，并调 `clearInsUrlSid()` 从地址栏删除 `sid` 参数。后续翻页、切回洞察页、20 秒轮询不再带 `sid` 请求，也不再豁免 `hide_archived`。
  - 新增纯前端视觉状态 `INS.hlSid`（紫环保留标记，绝不传给后端）：定位成功或手动展开某卡时设为该卡 `sid`，重绘后据此补 `.focus`（紫环仅此一颗）；用户手动收起该卡时 `hlSid` 清空、紫环消失。手动点击卡片不再写 `INS.sid`。
- **图表页间距**：`#insPane-charts` 设 `display:flex; flex-direction:column; gap:16px` 并配套 `#insPane-charts[hidden]{display:none}`（防 ID 优先级覆盖 hidden）；第一排 `.ins-kpi` 内部 `.kpi-cell` 分隔线保持不变，KPI 大卡、双列图表、活动热力图、三列统计块之间均为 16px。
- **侧边栏数字气泡**：`#navAccounts`（本地账号总数）与 `#navSessions`（当前迁移来源账号读取到的对话条数）由偏好 `ui_show_nav_counts`（默认 `false`，已加入 `DEFAULT_CONFIG` / `load_config` / `save_settings_payload` 布尔白名单与 `settings.js` 的 `DEFAULTS`/`normalizeCfg` 及迁移页「界面简洁与显示」开关）控制；默认隐藏，鼠标悬停导航项 `title` 始终显示数量说明，`applyNavCounts()` 统一处理显隐与 title。
- **开机自启真实检测与双向开关修复（关键）**：
  - 旧根因：`_schtasks` 先用 `utf-8` 解码 GBK 字节导致「模式」「状态」变乱码（`ģʽ`/`״̬`），且 `_parse_task_enabled_from_list` 只匹配 `状态|Status|Scheduled Task State` 漏掉中文「模式」「计划任务状态」，未命中默认返回 `True` → 开关永远显示开、每次点击都发 `enable=false`（只能关不能开）。
  - 新实现：`_decode_console_bytes` 优先 UTF-16 BOM / UTF-8 BOM / NUL 占比检测（UTF-16LE 无 BOM），再按 `GetACP()` 真实 ANSI 代码页（CP936 等，CP65001 走 utf-8）解码。`_autostart_status_real` 首选 `schtasks /Query /TN <name> /XML`，用 `_parse_task_enabled_from_xml` 在 `<Settings>` 块内解析 `<Enabled>`（**缺省无标签即 true**，`<Enabled>false</Enabled>` 为 false）；失败回退 `/FO LIST /V` 多字段名解析 `_parse_task_enabled_from_list`（匹配不到返回 `None`，无法确认时 `available=false` 且 `enabled=false`，绝不谎报开启）。
  - `_ui_autostart_set` 执行后对比 `fresh.enabled` 与目标 `enable`，不一致返回 `ok:false`、`error.code="AUTOSTART_VERIFY_FAILED"` 并附真实 `autostart`；`settings.js` 开关成功后调 `bridge().loadState({force:true})` 同步全局缓存。总览页「开机自启」卡 `#autoVal` 改用 `au.enabled`（兼容旧 `au.installed`），与设置页口径一致。

## 0.8 v1.6.9 切号提速与指纹缓存、认证稳妥加固、长路径补齐与自动跟随增强（补充契约）

- `VERSION="1.6.9"`，`GUIDE_VERSION` 仍为 `"1.6.0"`（不弹新手引导）。
- **切号提速（零风险优化批，实测 `plan_groups` 热缓存 17.81s → 0.19s 且随迁项完全一致）**：
  - **O1 指纹缓存**：`lineage.db` 的 `instance` 表新增 `fp_mask_hash` 列（`_open_lineage` 幂等 `ALTER TABLE` 迁移）；新增 `_mask_key` / `_fingerprint_many_cached` / `_save_fingerprint_cache_batch`（批量 `IN` 预读、miss 批量写回、异常自动回滚静默降级）。仅当 `with_raw=False`、`fp_mask_hash` 一致、`file_size` 相等且 `abs(file_mtime - st.st_mtime) <= 1e-4` 时命中复用 `content_hash`/`seq_json`/`messages`。`plan_groups`、`_build_plan`（`_fp`）与 `_compute_for_sids`（新增 `use_cache=True` 可选参数）统一接入；`with_raw=True` 与 `execute_transfer` 计算 `post_hash`（传 `use_cache=False`）强制真算。所有直接 `UPDATE instance SET content_hash` 的 SQL 均同步置 `fp_mask_hash=NULL` 防错配；`_save_instance_hash(..., mask_sids=None)` 保留已知 `fp_mask_hash` 或置 NULL。
  - **O2**：`_fingerprint_file` 每行只执行一次 `ORIGIN_RE.search`，通过 `_normalize_line(line, rx, is_origin=None)` 传参去重；消息计数与边界替换逻辑不变。
  - **O5**：`_kill_client` 改为分批合并 `taskkill /F /PID p1 /PID p2 …`（每批 ≤32 PID），**仍绝不传 `/T`**、保护集不变；批调用 OSError 或返回非 0 且批内多于 1 个 PID 时回退逐 PID 重试；返回值 `(issued, skipped)` 语义不变。
  - **O6**：新增轻量 `GET /api/switch-state`（需通过 `_token_ok()`，否则 401 `UNAUTHORIZED`），返回 `{"ok": true, "switch_state": read_switch_state(), "account": {"uid": current_uid()}}`。前端 `watchSwitch` 改轮询该接口，不再每 1.2s 触发全量 `ui_state`；仅在 `done`/`failed` 或最终确认时调 `loadState()` 同步全量页面。
  - **O7**：切号 `accounts switch --delay`、`_switch-worker --delay` 默认及 UI `switch` 动作 `--delay` 统一为 `0.5`（`max(0.5, ...)` 下限不变）；`relay now` 手动延迟保持原 `2.5` 不变。
  - **O8 前端立即轮询与防误判**：`app.js` 确认切号后 POST 发出即启动 `watchSwitch(name, uid, "", {early:true, pendingText})`（复用同一 toast，`doAction` 新增第 4 参 `opts` 支持共享 `toast` 与 `onFail`/`onNetErr`/`onBusy` 回调，并返回 Promise）。`early` 未拿到 `op_id` 前记录并排除首轮旧 `switch-state.id`，拿到 `d.op_id` 后严格按 `id` 匹配（新 worker 提前写出新 `id` 也会直接接管）；预检业务失败 `onFail` 立即停止本地轮询，由 `doAction` 在同一提示条常驻展示具体失败原因；POST 网络异常保持 early 提示重连，不误判完成。兜底规则收紧：仅在服务端完全无 `switch-state` 记录且不在 early 未确认阶段时，才按 `account.uid == target_uid` 判完成（避免切同号或并发切号时提前宣布成功）。
  - **O9**：切号在线预检 `_probe_snapshot_refresh` 与 `plan_groups` 用 `ThreadPoolExecutor(max_workers=2)` 并行（预检参数不变，`respect_backoff=False`；两线程各自打开关闭 DB 连接）；预检失败（`EXPIRED`/`WRITE_FAILED`/未放行 `UNVERIFIED`）或分组 `pause_blocked` 冲突仍在关闭客户端前安全中止。
- **verify 事件驱动（带原稳定窗口兜底）**：`_verify_client_login_state` 保留原否定性检查与 `settle=14s` 稳定窗口兜底（返回值仍为 `bool`）；每轮先查 `.logged-out`（出现立即返回 `False`），sleep 取 `min(interval, 0.5)`；若 `.info` mtime 晚于函数入口基准、RT 指纹（明文 sha256 或加密信封 canonical JSON sha256）与入口不同、`account.uid == target_uid` 且客户端进程存活，连续稳定满 `_VERIFY_EVENT_HOLD_SEC = 2.0` 秒即提前返回 `True`；未观测到轮换回写则按原逻辑走稳定窗口。
- **认证稳妥加固包（降低触发概率 + 消除快照脱节误报；不宣称根治客户端双 refresh 竞态）**：
  - **快照脱节自愈 `_sync_client_to_snapshot(uid, reason="")`**：校验 uid 在绑定注册表中、客户端 primary `.info` 的 `account.uid` 匹配且 AT/RT 非空、无有效登出标记（`.logged-out` 存在且 mtime `>= .info mtime - 0.01` 拒绝；`mt_info <= logout-origin mtime + 0.05` 拒绝），仅当令牌与快照不同且客户端 `.info` mtime 晚于快照 mtime 时，**先原子备份旧快照到 `backups/pre-sync-<时间戳>-<uid8>.info`（备份失败中止覆盖）**，再 `write_bytes_atomic` 写入客户端原始字节（绝不触发在线 refresh）。接入：① `_apply_switch` 的 pre-switch sync（改为对 `cur_uid` 调用，不再要求 `cur_uid != target_uid`）；② `_account_full` 积分查询抛 `AUTH_REJECTED` 且 `uid == current_uid()` 时自动同步快照并用 `load_ctx` 重载重试一次查询，重试成功则正常返回 `ok` 不误标未授权。
  - **sidecar 备份与清理区分**：`_auth_sidecar_paths(auth_path, for_backup=False)` 默认仍只返回 3 个核心 marker（`.logged-out`、`.logout-origin.json`、`.device-report`）；`for_backup=True` 额外包含 `*.observation.json`（含 `<name>.<hash>.observation.json`）与 `*.migrated`。`_clear_auth_sidecars` 全量备份后，核心 marker 删除失败仍按原语义中止；`.migrated` 备份后删除；primary 的 `observation.json` 只备份保留不删，mirror 的 observation 一并清理且失败不阻断切号。mirror `.info` 写入策略保持原样（未停写）。
  - **轮换后时间字段对齐**：`_probe_snapshot_refresh` 用真实轮换响应的 `expiresIn`/`refreshExpiresIn`（兼容蛇形与绝对时间键）更新快照**已有**的 `lastRefreshTime`（毫秒）、`expiresAt`/`refreshExpiresAt`（毫秒）、`expiresIn`/`refreshExpiresIn`（秒），不新增键；`_build_switch_payload` 沿用快照 `auth`。
  - **切号后 10 分钟令牌退避**：`_apply_switch` 写凭据、清 marker、校验全部成功后 `_set_token_backoff(target_uid, 600.0)` 落盘 `data_dir()/auth-refresh-backoff.json`。`_probe_snapshot_refresh` 新增 `respect_backoff=True` 默认参数：受保护路径（如自动接力预检）在退避期返回 `UNVERIFIED`（不发 HTTPS、不消费 RT），自动接力 `allow_unverified=False` 时安全跳过本次；显式绕过 `respect_backoff=False` 仅限手动切号预检、`_apply_switch` 补做预检、手动 `relay now` 与手动重试切换。`_account_full` 在退避期内积分查询 401 且自愈未成功时不标 `unauthorized`/`needs_relogin`，置 `state="unchecked"` + `notice="切号后令牌退避保护中，暂不判定授权失效"`，前端继续展示 `last_credits`。
  - **能力边界说明**：refreshToken 一次性轮换、客户端 `auth:refreshSession` 与 `harness.auth.refresh` 双消费者竞态、`confirmed_expiry` 后主动 `beginLogout` 属于客户端/服务端机制，插件侧只能降低触发概率；本轮未改用官方 `accountSwitch.switchTo` RPC，未做 O3/O4/T1~T4。
- **共享圈补齐：P0 长路径 + P1 可观测性 + P2 B/C 双保险**：
  - **P0 Windows 长路径**：`_win_lp(p)` 用 `os.fspath`（兼容 `DirEntry`/`PathLike`）、`abspath`、统一反斜杠，处理已有 `\\?\` 与 UNC（`\\?\UNC\`）；非 Windows 原样返回。**DB/JSON/manifest/日志中仍存普通路径，仅在文件系统 IO 调用处包 `_win_lp`**。已覆盖 `ensure_dir`、`_write_clone_jsonl`、`_prepare_staging`（`isdir`/`copytree`）、`_place_staged_files`、`_move_path`（先 `os.rename(_win_lp)` 再回退 `shutil.move`）、`_cleanup_staging`、`_discard_staging_files`、`_move_to_recycle`、`_move_session_files_to_recycle`、`_restore_moved_pairs`。`_prepare_staging` 函数内 `try/except Exception` 自清理：异常时先尽力用 `_win_lp` 删除本次创建的 `stage_dir` 与 `stage_jsonl` 再原样抛出，不再泄漏 `.wbt-stage-*.tmp` / `.wbt-stagedir-*`。代码不会跨批次删除其它任务的暂存文件。
  - **预检跳过口径契约**：`execute_transfer` 所有返回分支（含 manifest 与幂等 replay）在保持 `"skipped"` 总数不变前提下新增 `"skipped_precheck"`（`blocked`/`planned_action=="blocked"`/非 `executable` 且非策略 `skip` 的条数）与 `"skipped_items"`（每项含 `src_sid`、`title`、`reason`、`precheck` 布尔标记）；同 hash 相同（`skip_identical`）、目标已有同 lid（`already_in_target`）等正常跳过不计入 `skipped_precheck`。
  - **P1 补齐可观测性**：`_run_fill_batches` 返回 dict（`copied`/`skipped_existing`/`skipped_precheck`/`client_restart_hint`/`errors`/`precheck_incomplete`/`op_ids`），内部两处调用点（`share_fill_now` 与 `apply_share_setup`）均已适配。`share_fill_now`（签名不变）持久化到 `share-state.json`（`_load_state` 白名单已扩展）：`last_fill_text`（仅零问题时写「刚刚（手动补齐）」或「刚刚（自动补齐）」，否则如实写部分/失败摘要）、`last_fill_at`、`last_fill_ok`、`last_report`、`last_errors`（全量未完成明细最多 200 条，含 `to_uid`/`account_label`/`src_sid`/`title`/`category`/`message`）、`last_fill_kind`（`manual`/`auto`）、`last_copied`/`last_skipped`/`last_incomplete`。预检跳过以 `category="precheck_skipped"` 计入未完成明细，**绝不混入「跳过 N 份已有的」**。每次补齐写一行到 `<toolbox_dir>/logs/share.log`。`ok` 规则：零问题或 `copied > 0`（部分补齐）为 `True`，`copied == 0` 且有未完成项为 `False`（附 `error.code="SHARE_FILL_FAILED"`）；返回含 `errors`（=全部未完成明细）、`skipped_existing`、`skipped_precheck`、`incomplete_count`。`compute_share_status` 在配置与未配置分支均透出 `last_fill_at`/`last_fill_ok`/`last_report`/`last_errors`/`last_fill_kind`。前端 `share_panel.js` 操作失败（`r.ok !== true`）也执行 `loadAndRefresh()`，并在抽屉「会话同步总览」卡片内新增常驻最近结果摘要与完整错误明细滚动列表（`esc()` 转义，支持仅前端「清除提示」，新补齐自动重新显示）。
  - **P2 方案 B（动态池精准随迁成员同步）**：`_prepare_share_follow_member_sids(target_uid, kind)`（`kind` 为 `"switch"`/`"relay"`）在 `share_circle_config.group_id` 存在且对应 `follow_switch`/`follow_relay` 开启时，复用 `wb_share._load_dataset`/`_build_pool`/`_source_sid_for_item` 计算动态池，仅将**目标 `uid` 当前缺失对应 `lid` 且有本地 JSONL 的源代表 sid** 写入 `tool_group.member_sids_json`（只改 `member_sids_json`/`updated_at`，不动 `conflict_policy`/`mode`/`filter_json`），避免目标已有 lid 的分叉内容在 `keep_both` 下被重复复制；目标全齐写 `"[]"`（`_resolve_group_entries` 对空 `member_sids` + 空 `filter` 返回 `[]`，`plan_groups` 实测 0 随迁项）。挂钩三处：切号预检 `_do_group_plan`（`plan_groups` 前）、`_run_group_follow_stage` 开头（客户端关闭后）、`_relay_handoff_core`（`plan_groups(trigger="relay")` 前）。全程异常捕获记日志降级按原配置继续，绝不阻断切号/接力主流程。
  - **P2 方案 C（完成后异步补缺队列）**：切号/接力成功标 `done` 后（含客户端未运行的同步 `SWITCHED` 分支）在对应 `follow_switch`/`follow_relay` 开启时调 `_share_auto_fill_enqueue` 写入 `data_dir()/share-auto-fill-queue.json`（同 `uid` 未完成项合并，保留全部未完成项与最近历史，总上限 20 条）。常驻 `cmd_daemon` 每轮（20s）调 `_share_auto_fill_queue_tick()`：非阻塞锁防重入、`switch-state` 非 `done`/`failed` 且最后更新距今 <30 分钟时跳过；先原子标记 `processing=True` 再释放锁调用 `_ui_share_lane_action("share_fill_now", {"to_uids":[uid], "reason_kind":"share_fill_auto_switch"})`（`_ui_share_lane_action` 已支持 `reason_kind` 字符串透传，缺省仍为 `"share_fill"`）。零问题标 `done` 并调 `_invalidate_state_cache()`；失败按 `not_before = now + 40` 重试，`attempts` 达 3 次后标 `done=True` 不再重试（失败明细保留在 `share-state.json` 与 `share.log` 由面板展示）。daemon 未运行时队列项保留，待 daemon 下次启动后消费。

## 1. 每日签到

- 当前登录账号：`... wb_toolbox.py checkin`
- 全部绑定账号 + 当前账号：`... wb_toolbox.py checkin --all`
- 指定账号：`... wb_toolbox.py checkin --account <名字>`
- 结果 `SUCCESS` = 本次领取成功；`ALREADY` = 今日已签过（正常，不是失败）；`AUTH_REJECTED`（HTTP 401）= 登录失效，提示用户用 `accounts login start --account <账号名>` 重新登录（或界面「重新登录此账号」）；`FORBIDDEN`（403）= 权限/活动条件不满足。
- 签到是幂等的，重复调用不会多领；**不要循环重复调用**领取接口。
- 静默模式 `--silent` 供计划任务使用：不打印，写入 `~/.workbuddy/toolbox/logs/checkin.log`。

## 1.1 派猫猫旅行与自动签到开关（成长中心，手动 + 可配置自动）

- 只读状态：`... wb_toolbox.py travel status [账号名]`（缺省列出当前登录 + 全部绑定账号）。每行 `label` ∈ `untraveled`（可派出）/ `traveling`（旅行中）/ `arrived`（可领取）/ `finished`（今日已结束）/ `unsupported`（国际版不支持）/ `error`（读取失败），并带 `location_name`、`arrive_at`、`duration_hours`、`reward_credit`、`can_depart`、`can_claim`。
- 手动派出：`... wb_toolbox.py travel depart [账号名]`；手动领取：`... wb_toolbox.py travel claim [账号名]`。**两者都是写操作，执行前必须获得用户确认**；不要循环调用。总览的手动签到/派猫按钮不受自动开关影响，随时可用。
- **自动开关与默认时间（v1.5.0，默认全开，相互独立）**：
  - 查看自动状态：`... wb_toolbox.py travel auto status`（返回 `enabled`（自动派猫开关）、`auto_checkin`（自动签到开关）、`time`（默认时间）、`claim_delay_sec`、`pending`、`run_day`、`last_trigger`、`last_summary`、`last_claim`）。
  - 开关自动派猫：`... wb_toolbox.py travel auto on` / `travel auto off`（写 `config.json` 的 `travel_auto_enabled`）。
  - 修改默认执行时间：`... wb_toolbox.py travel auto --time 08:00`（`HH:MM` 格式，也支持 `travel auto on --time 08:00` 一起改）。
  - 开关自动签到 / 其他面板偏好：`... wb_toolbox.py settings` 查看全部设置；`... wb_toolbox.py settings set --json '{"auto_checkin": false, "travel_time": "09:00"}'` 修改（走 `settings_save` 同一套白名单与格式校验，未知键忽略，`HH:MM` 错误报 `BAD_TIME`，类型错误报 `BAD_REQUEST`，失败不改盘）。
  - 触发规则：每天 Windows 登录后一次 + 每天 `travel_time`（默认 `08:00`）一次。到点时按 `auto_checkin` 决定是否做「每日签到」、按 `travel_auto_enabled` 决定是否「派猫猫旅行」（未派出的派出，已到达的顺手领掉）。两个开关都关时不做空跑调度；**关闭自动派猫后，已在外面的猫到期仍会照常领回**（待领取定时领取始终运行）。电脑休眠、关机或错过时间点，下次开机/下一轮触发补跑。守护进程每 20 秒重新读取 `config.json`，改完无需重启服务即生效。
  - 领取：派出成功后不在接口上轮询，按派出后固定 **4 小时 10 分（15000 秒）** 设一次性定时点，到点统一领取一波（同一批账号一起领），领完即止；暂未到达或网络失败会间隔重试，最多 8 次。当天没领到的待领取记录会保留，**下次开机时先补领，再执行当天已开启的任务**。
  - 状态文件：待领取与运行记录保存在 `~/.workbuddy/toolbox/travel-auto.json`（重启不丢）；开关与时间在 `~/.workbuddy/toolbox/config.json`。
  - 依赖开机自启守护进程（`WorkBuddyToolbox-Daemon`，见第 6 节）运行；未安装登录自启时不会自动触发，提示用户安装 `-Autostart`（或 `autostart install`）。
- 判断以服务端 `state` 为准：`idle` + `daily_limit_reached` 即官网「累了，明天再来吧」，按已结束汇报；缺 `state` 或未知 `state` 一律当失败，**不要当成 idle**；HTTP 429 只是限流，只有服务端文案明确 daily limit 才算当日已派；派出时按地点列表依次尝试，`location not available` 换下一个地点。
- 结果码：`TRAVEL_DEPARTED`（已派出）/ `TRAVEL_CLAIMED`（已领取，`report` 带奖励积分）/ `TRAVEL_ALREADY`（已在旅行中）/ `TRAVEL_DAILY_LIMIT`（今日已派）/ `TRAVEL_ARRIVED`（已到达，需先领取）/ `TRAVEL_TRAVELING`（旅行中）/ `TRAVEL_NOT_ARRIVED`（还没回来）/ `TRAVEL_SKIPPED`（无地点 / 无 Buddy / 国际版）/ `TRAVEL_ERROR`（读取或操作失败，看 `report`）。
- 仅国内版账号支持成长中心；国际版账号直接短路，不会发请求。
- Web 控制台：与「每日签到」共用总览同一张卡片，右上角自绘下拉切换［每日签到 / 派猫猫旅行］，切到旅行模式才按需读取 `/api/travel`；逐账号给出「派出 / 领取 / 重试」按钮，卡片底部按真实开关与时间说明自动规则；选择记在 localStorage。

## 1.2 对话全文检索与查看会话（上下文洞察 → 会话卡片）

数据来自本机 `~/.workbuddy/projects/` 下全部账号的转录 `.jsonl`，索引与统计同库（`~/.workbuddy/toolbox/insights.db`），首次升级到 1.3.2 会自动清空并后台重建一次（约数秒，页面有进度提示）。

- **面板里用**：点「按工作区分组」右侧的胶囊按钮「对话检索」展开面板（再点一次收起），输入关键词（空格分隔多词，默认同时包含，可勾「任一匹配」），可限定时间范围/账号；结果按会话聚合，点「查看」打开会话弹窗并定位到命中消息。点「复制给 AI 检索」得到一段提示词，直接粘给本 Agent 即可做语义筛选与汇总。
- **查看会话**：每个会话卡片右下角「查看会话」按钮 → 二级弹窗；正文可滚动，左侧目录以用户提问为锚点点击跳转，右上角搜索图标做弹窗内关键词查找（上一个 / 下一个，高亮），X 关闭（Esc 也可）。
- **CLI（供本 Agent 做语义筛选 / 汇总）**：
  - `... wb_toolbox.py search <关键词...> [--days 30 | --start YYYY-MM-DD --end YYYY-MM-DD | --all] [--any] [--role user|assistant] [--uid <账号>] [--sid <会话id>] [--limit 50] [--per-session 3] [--merge] [--include-archived] [--include-deleted]`
  - 返回 `{ok, query, terms, any, role, range, total_hits, sessions:[{id,title,workspace,cwd,uid,account,hits,last_ts,matches:[{idx,ts,role,snippet}]}], sessions_total, scanned, truncated, index}`；`index.running=true` 时说明索引还在重建，稍等重试。
  - 默认搜索全部日期（CLI `--days` 默认为 0，即全部日期；限定近 30 天用 `--days 30`）。关键词是字面匹配（子串、不分大小写），不是正则、不是向量检索。默认排除已在客户端软删的对话（`deleted_at` 正时间戳；加 `--include-deleted` 或 HTTP `include_deleted=1` 包含），同时默认隐藏已归档会话（`status='archived'`，加 `--include-archived` 或 HTTP `hide_archived=0` / `include_archived=1` 包含；显式 `--sid` 单会话检索不受归档隐藏限制）。
  - **做「AI 语义检索」时**：先拆出 2~5 组同义词 / 相关说法分别 `search`（比如“换号/切换账号/切号”），再对命中的会话按 `sid` 读上下文（`--sid <id>` 可列出该会话的全部消息、不带关键词；或让用户点「查看会话」），最后按会话归纳「哪个号、哪次对话、说了什么」，并附时间与会话标题。
  - 索引里的消息只含用户与助手的可见文本（不含系统提示、工具调用参数、子代理转录），单条超过 2 万字会截断；图片不参与检索。

## 2. 账号绑定与一键切换

- 查看绑定：`... accounts list`（标出当前登录账号 `active`）
- 绑定当前登录账号：`... accounts bind <账号名>`（需先在 WorkBuddy 客户端登录要绑定的那个账号；改绑/改名加 `--force`）
  - 客户端处于已登出状态时返回 `LOGGED_OUT`，缺少访问令牌时返回 `NO_ACCESS_TOKEN`；两者都要提示用户先在客户端完成登录再绑定。
- 切换：`... accounts switch <账号名>`
  - 说明：默认走“后台分离进程”——约 1.5 秒后自动关闭 WorkBuddy、写入目标账号登录态并重新拉起客户端。**当前对话会中断**，需提前告诉用户。
  - 客户端未运行时加 `--no-launch`：只备份并写入目标登录态，不关闭/启动客户端，下次打开 WorkBuddy 即生效（Web 控制台会自动这样处理）。
  - **临时接管保护（v1.6.0，切到非默认顺位时默认开启）**：若目标不是积分池当前默认下一站，且未加 `--no-lane`，切号写登录态成功后自动在 `session-lane.json` 开启临时车道（保护时长默认 `lane_protect_minutes=30` 分钟，可用 `--lane-minutes` 覆盖），保护期内自动值守只提醒不切号、未指定目标的默认接力按当前锚点顺延不回弹；切回默认下一站自动归位。加 `--no-lane` 则本次纯切号不开保护。详见 0.1 节。
  - **分组随切随迁**：默认读设置 `mg_follow_switch`（默认开，即跟随开启了「手动切号跟随」的分组规则；可在左下角「设置 → 对话迁移」关闭默认跟随；没有任何分组时与纯切号完全一致），`--follow-groups` / `--no-follow-groups` 显式指定时优先。执行顺序（C4 原子闸门）：① 在线预检目标令牌 + 分组预检（若分组有「暂停询问」冲突返回 `GROUP_CONFLICT_PAUSE`，客户端未关闭、0 数据改动）→ ② 关闭客户端并确认退出、取跨进程迁移锁 → ③ 分组会话原子随迁（`transferring` 阶段，按成员真实所在源分批、同事务提交；若随迁失败则**中止切号、不写入目标登录态**）→ ④ 写入目标凭据 → ⑤ 启动客户端并验证。目标本来就是当前账号（`ALREADY_ACTIVE`）时不会迁移/复制任何会话。
  - 必须先向用户确认“要切换到哪个账号、确认后客户端会自动重启”再执行。
  - 返回 `ALREADY_ACTIVE` 表示已是该账号，无需操作；`SWITCH_SCHEDULED` 表示已安排切换。
  - 切换前原登录态会自动备份到 `~/.workbuddy/toolbox/backups/pre-switch-*.info`。
  - **切换前会在同一账号的刷新锁内预检 refreshToken**（拿到锁后重读磁盘最新快照）：该令牌一次性轮换，快照里的旧令牌可能已被服务端撤销（`session revoked`），而 accessToken 仍然有效 —— 本地校验查不出，只有真正发起 refresh 才能暴露。
    - 服务端明确拒绝（401/403）→ `SNAPSHOT_EXPIRED`，**不会关闭客户端、不会写入任何文件**；引导用户 `accounts login start --account <账号名>` 重新登录（或先在客户端登录后 `accounts bind <账号名> --force`）。
    - 结果不明（网络不可达 / 5xx / 无法解密 / 响应缺令牌 / 拿不到锁）→ `PRECHECK_UNVERIFIED`，**默认暂停切换**（网络不可达不等于令牌有效，也不等于刷新没发生）。先恢复网络或重新登录；只有用户明确要求离线继续时才加 `--allow-unverified`。
    - 令牌已轮换但无法重新封装或写回失败 → `SNAPSHOT_WRITE_FAILED`，阻止切换；写回失败时同目录会有 `<uid>.info.rotated-<时间>` 可恢复副本，新令牌不丢。
  - 预检成功时会把服务端返回的新令牌重新封装并在锁内写回快照，保证轮换链完整。
  - 切换进度写入 `~/.workbuddy/toolbox/switch-state.json`（排队 → 关闭客户端 → [开启分组随迁时：正在随迁分组会话 transferring] → 写入登录态 → 启动客户端 → 等待确认 → 完成/失败），接口返回 `op_id`；失败时 `code`/`message` 会写明原因，可直接转述给用户。`relay now` 失败返回 `RELAY_PARTIAL` 表示「对话已迁移但账号切换未启动」，要分开汇报，不要笼统说失败。
  - 切换会一并备份并清除客户端的登出标记 `<auth>.logged-out`、`.logout-origin.json`、`.device-report`。**这些文件残留时客户端会忽略写入的登录态并显示已登出**（5.13.x 起）。清除失败返回 `SIDECAR_CLEAR_FAILED`，提示用户关闭 WorkBuddy 后重试。
  - 客户端重启后 worker 会复核实际登录态：要求**连续稳定 14 秒**且无登出标记才判成功（客户端约 2 秒发起 refresh、约 5 秒在 refresh 失败后登出，检查过早会得到假成功）。失败会在 `switch.log` 记 `verify FAILED` 并让切换整体返回失败，此时应告知用户「客户端仍显示未登录」，并让其查看 `~/.workbuddy/logs/daemon.log` 中的 `logoutMarkerHit`。
- **单账号重试（不切换）**：`... accounts probe <账号名>` —— 只重新检查一个绑定账号的登录态与积分，更新账号库状态（`ok` / `failed` / `unauthorized` / `unchecked`），不影响其他账号、不切换、不关客户端。返回 `state`、`report`（含「上次成功读到 X 分」的提示）与 `account`。
- **OAuth 重新登录**（失败/未授权账号卡上的「重新登录此账号」，或登录失效时）：
  1. `... accounts login start --account <已有账号名>`：向官方申请登录 state，返回 `loginId` 与 `verificationUri`（浏览器授权链接，600 秒内有效）。给新账号用 `--bind <账号名>`（登录后自动绑定）；`--variant cn|ai` 缺省按账号域名判断。
  2. 让用户在浏览器打开 `verificationUri` 完成授权，然后 `... accounts login poll <loginId>`：轮询用**发起时固定的档位**（端点 / platform / state），未授权返回 `LOGIN_PENDING`（继续等）；授权完成会拉取账号资料、校验 domain 档位与 UID，一致才把令牌重新封装写入快照并入库，返回 `LOGIN_DONE`。**浏览器打开链接不等于已登录**，必须以 `LOGIN_DONE` 且 `login.ok: true` 为准；失败时看 `login.error`（如 `OAUTH_UID_MISMATCH`：授权的账号与要重新登录的账号不一致，已拒绝入库）。
  3. 取消：`... accounts login cancel <loginId>`；查看最近请求：`... accounts login status [--account <账号名>]`。
  4. 登录请求存在 `~/.workbuddy/toolbox/oauth-logins.json`（只含状态与官方 state，不含任何令牌），进程重启后可继续轮询同一个 `loginId`；但 CLI 每次 poll 需要带同一个 `loginId`，在 Web 控制台里点「重新登录此账号」会自动轮询到完成。
- 移除绑定：`... accounts remove <账号名>`（只删除本机快照绑定，不影响账号本身）
- 账号名规则：1~32 位中文/英文/数字/`._-`，以文字或数字开头，不能用 `current`/`client`。
- 要做积分池/接力/多账号迁移，至少绑定两个账号（主号 + 小号）。

## 3. 查看用量与积分

- 总览（推荐）：`... status --with-usage --days 7`
- 仅积分与签到状态：`... status`（`--account <名字>` 可查绑定账号）
- 仅本机用量：`... usage --days 7`
- 汇报要点：`credits.total`（当前总积分）、`credits.subscription`、`credits.expiring_soon`（最近到期批次：剩余量/到期时间）、`credits.packages`；`checkin.today_checked_in`、`checkin.streak_days`、`checkin.total_credits`；`usage.by_day` 与 `usage.totals`（Token 与积分消耗）。
- 数字必须照脚本返回值汇报，不要自行估算或编造；`usage.note` 中的口径说明可简要转述。
- 用户问到「活动热力图 / 哪天最活跃 / 连续用了几天」时，引导到 Web 控制台「上下文洞察」页：月历热力图按月展示每日计费 Token 活跃度（7 列周日起、固定 32px 格子、只渲染到今天），点击标题可选年份和月份，‹ › 翻月（只换月历视图，不改整页日期范围），「今天」回到今天并选中当天；悬停显示当日明细，点击某日联动上方图表与统计，再次点击或「取消选中」恢复之前的范围。工具条上的「日期范围」控件点开是自绘弹层（全部 / 今天 / 近 7 天 / 近 30 天 / 本月 / 上月 / 近 90 天 + 任意起止日期 + 清除单日），选「全部」即不限制日期，切换后整页（KPI/图表/统计/会话）同步变化。数据来自 `api/insights`（含 `calendar` 字段，支持 `all=1`）与 `api/insights/calendar`，需先在本机建立索引（页面有「重建索引」按钮）。

## 4. 对话迁移、真复制与血缘（v1.4.0）

目标账号必须是已绑定账号（先 `accounts list` 确认；没有就引导用户登录目标账号后 `accounts bind <名字>`，或用 OAuth 登录绑定）。

**先分清两种模式（务必在执行前向用户说清楚）**：
- **移动归属（`--mode move`，CLI 默认）**：只改 `sessions.user_id`，会话 ID 不变，执行后**原账号不再显示**这些对话；同 ID 不新增副本。当不开 `--with-spaces` 时，工具会把残留 `space_id` 映射到目标自有同名空间或置 NULL（不再指向源空间）。
- **复制副本（`--mode copy`，Web 工作台默认）**：源账号完整保留，为目标生成**新的会话 ID** 并克隆转录文件：
  - 流式精确替换正文里的源会话 ID（含 `sessionId`、`_meta.baggage` 里的 `codebuddy.session_id=` 与工具结果路径），在继承历史末尾追加 `toolbox-origin` 标记（标记之前=继承历史，标记之后追加的新对话=新增用量）；
  - 复制同名目录下的附属文件（`tool-results/` 等；`subagents/*.jsonl` 原样复制、不改子代理自身 sessionId），改写 `.acp-session.json` 的 `acpSessionId=new_sid`；
  - **不复制** `.file-rollback.ndjson`、`session_usage`、`session_turn_interruptions` 与 `edge_sync_mapping`（新会话的云端映射由客户端自建）；
  - **用量隔离（E4）**：`toolbox-origin` 之前的继承历史默认不计入 Token/积分/工具调用统计（`usage` 与「上下文洞察」只统计克隆后的新增消耗），消息正文仍可全文检索。

常用命令：

1. 列表：`... sessions list [--account <名字>]`（只列 local 未删除会话；Web 工作台会额外只读展示 cloud 会话并禁止直接改归属）。
2. 执行迁移/复制（写操作，先确认）：
   - 移动：`... sessions migrate --to <目标账号> --ids <id,...> --mode move`（或 `--all` 显式全量）
   - 复制：`... sessions migrate --to <目标账号> --ids <id,...> --mode copy`
   - 携带项：`--with-spaces`（移动时独占空间转归属/同名合并；复制时只复用或新建目标自有空间，绝不动源空间）、`--with-memory`、`--with-connectors`、`--with-automations`（移交源全部自动化归属，默认关闭）、`--reset-cloud-mapping`（移动专用）、`--full`（全部开启，仍受 `--mode` 控制复制还是移动）。`--dry-run` 预览不写入，且附带 `precheck` 逐条计划。
   - 执行前 CLI 会先做跨进程互斥（`Local\WorkBuddyToolboxMigration`）、SQLite 在线备份、`BEGIN IMMEDIATE` 与行数核对；结果写 `lineage.db` 与 v3 `backups/migrate-*.json`（含 `pre_row_json`/`post_row_json`/`pre_hash`/`post_hash` 与幂等键）。传了 `--ids` 就必须非空，空选择返回 `NO_SELECTION`（绝不当作全部）。
3. 血缘账本、护照与指纹（只读）：
   - `... lineage overview`：全库三口径统计与家族列表（`logical_count`、`replica_count`、`version_sum`、`max_identical` 等）。
   - `... lineage passport <会话ID 或 L-编号>`：根来源、当前各账号副本分组、五态 `pair_states`、按时间排序的 `events`（含 `confidence`：`observed` 实时观测 / `manifest` 历史清单回填 / `inferred` 指纹推测 / `unknown` 来源未知）与关联批次。
   - `... lineage scan`：同步计算/刷新本地会话规范化内容指纹（计算时遮蔽该家族全部已知与历史成员 sid 并归一 baggage，跳过 `toolbox-origin` 行；不是按标题判同源）。
   - `... lineage diff --a <sidA> --b <sidB>`：真实五态对比（共同前缀、各自独有消息摘要、`can_fast_forward`）。
   - 历史 `backups/migrate-*.json` 会自动回填为 `manifest` 可信度的只读历史事件（含已回滚记录，幂等不重复），因此升级后即可追溯过去的移动链。工具之外发生的复制只能标「推测/未知」，不冒充事实。
   - 线性领先无损快进：`... lineage fast-forward --from-sid <领先sid> --to-sid <落后sid>`（写操作，需确认；仅当一方消息序列是另一方严格前缀时执行，先备份再追加缺失尾部，`Diverge`/`Unknown` 一律拒绝）。
4. 回滚（写操作，需确认）：
   - 回滚指定批次：`... sessions rollback --op-id <批次op_id>` 或 `--manifest <路径>`（`--manifest` 仅支持 `~/.workbuddy/toolbox/backups/` 根目录下的 `migrate-*.json` 历史 v2 移动清单，其它路径或非登记副本一律拒绝）；加 `--dry-run` 先看逐条回滚计划再执行。`... lineage batches` 列出全部批次与可回滚状态。
   - 安全规则（D4）：不再只回滚「最新一份」。移动项若已被再次迁走（如 A→B→C）不强拽、只跳过并如实报告；移动后在目标里又聊过新内容的，不强拽归属，而是把目标最新版**另存一份恢复副本**到原账号；复制新建的副本若内容未变则软删 DB 行并把 JSONL/目录/acp **移入 `~/.workbuddy/toolbox/recycle/`（可恢复，绝不物理删除）**，若复制后已有新对话则保留不动。绝不整库覆盖备份（避免丢无关新数据）。

### 4.1 会话分组与随切随迁（`groups`）

分组保存在独立 `lineage.db`（`tool_group` 等表），**绝不占用原生 `group_id`**（原生 `group_id` 已被云端定时任务占用）。

> **重要区分（用户反馈「分组没带工作区」时先查这里）**：WorkBuddy 客户端侧边栏的「分组」= `workbuddy.db` 的 `spaces` 表 + `sessions.space_id`（按 `user_id` 隔离的空间，客户端还有内存缓存，只在收到 `spacesChanged` IPC 事件时刷新），与本节工具箱内部的「分组跟随 `tool_group`」**完全不是一回事**。
> - 复制副本（`execute_transfer` mode=copy）自 v1.6.1 起**保留源会话 `created_at` 与 `last_activity_at`**（不再刷成当前时间导致旧副本以「xx分钟前」霸占「最近」），`cwd` 保留不变；副本 `space_id` 经路径优先匹配（`_norm_space_path` 规范化比较 `primary_folder_path` / `create_folder_path` / `space_folders.path`）与 `_ensure_valid_space_for_target` 兜底，确保属于目标 `user_id` 且未删，否则置 `NULL`；新建副本空间时 `source_kind='seed'` 改写为 `'user'` 并在 `space_folders` 缺失时自动补写。返回 JSON 含 `spaces_changed` 与 `client_restart_hint`（共享补齐和迁移完成弹窗已透传提示）。
> - 若用户反馈侧边栏只显示部分分组：先用只读方式（`mode=ro`）查 `spaces` 与 `sessions.space_id` 归属，解释客户端缓存机制，建议用户**自己手动完全退出并重开 WorkBuddy 客户端**（AI 绝不擅自杀客户端进程打断当前对话）；涉及整理真实 `spaces`/`space_id` 归属的写库操作必须先向用户说明并备份、取得明确同意。

- 列表：`... groups list`（含每个分组解析出的成员数与明细）。
- 新建/更新：`... groups save --json '<JSON对象>'`。字段：
  - `name`（必填 1–40 字）、`group_id`（不传为新建，传了为更新并 `rule_rev+1`）
  - `mode`：`copy`（默认，源保留）或 `move`
  - `target_policy`：`to_target`（跟随本次切换/接力目标）/ `fixed`（配 `fixed_target_uid`，必须是已绑定账号 uid）/ `next_pool`（积分池下一站）
  - 触发器独立开关：`trigger_manual`（默认 `true`）与 `trigger_relay`（默认 `false`）
  - 冲突策略 `conflict_policy`：`pause`（默认，分叉暂停询问）、`skip_identical`（相同跳过、分叉仍问）、`keep_both`（分叉并存不覆盖）、`overwrite_clone`（只覆盖带工具克隆标记的副本，非克隆副本自动降级为并存保护）
  - 成员：`member_sids`（钉选会话 sid，按逻辑会话家族归并）、`excluded_sids`（手动排除优先于动态规则）、`filter`（`{"space":"空间名包含","keyword":"标题关键词"}`）
  - 随附包 `extras`：`{"spaces":true,"memory":false,"connectors":true,"automations":false}`（`automations` 默认 false；云端会话 `cloud_policy` 默认跳过）
  - `enabled`（默认 true）。删除规则用 `... groups delete <group_id>`（只删规则不动会话）。
- 预演与立即同步：`... groups preview --trigger manual|relay --target <绑定账号名>`（0 写入，列出跨源归并与冲突决策）；确认后 `... groups run --trigger manual --target <名>`（立即把分组同步到目标，**不切换登录态**；写操作需确认）。
- 跟随逻辑要点：成员可能分属不同源账号，引擎按每个成员当前真实 `user_id` 归集并在同一事务提交；目标已有相同指纹副本幂等跳过，重试由幂等键去重不产重复副本。

## 5. 积分池与积分接力

场景：多个账号各有独立积分与到期时间（积分不融合），需要“先用快到期的那份、余额不足时换号继续干，任务不断档”。

- 查看积分池与排序：`... pool`（`--threshold N` 可覆盖阈值）；排序按**临期优先**（最早到期时间升序、其次余额降序），当前账号之外余额 > 阈值的绑定账号才能当目标。
- 接力计划：`... relay plan [--threshold N]`。
- 立即接力：`... relay now [--to <账号>] [--ids <id1,id2> | --all | --session-id <sid>] [--mode move|copy] [--follow-groups|--no-follow-groups]`
  - **v1.4.0 安全顺序变化（重要）**：先对目标快照做**在线 refreshToken 预检**——若目标令牌 401/已撤销（`SNAPSHOT_EXPIRED`）或网络不明（`PRECHECK_UNVERIFIED`），在**迁移任何对话与关闭客户端之前**直接中止，不会再出现「对话搬过去但号切不过去」。如浏览器授权已过期，引导 `accounts login start --account <账号名>` 重新登录后再接力。
  - 范围：默认取当前对话 `CODEBUDDY_SESSION_ID`（或 `--session-id`），`--ids` 指定多条，`--all` 显式全量；`--mode` 默认 `move`（交接当前进度，源不再显示），可选 `copy`（源保留副本，copy 模式下 `--all` 也不移交自动化归属）。
  - 分组跟随：默认读设置 `mg_follow_relay`（默认开，开启后把 `trigger_relay` 分组并入交接清单，跨组按家族去重），CLI `--follow-groups` / `--no-follow-groups` 显式指定时优先于设置。若分组有 `pause`（界面「先暂停问我」）未决冲突，会在迁移前报 `GROUP_CONFLICT_PAUSE`（数据未动）。Web 控制台「积分接力」卡的手动交接使用独立勾选框，未勾选且未选全量时绝不搬全部。
  - **手动目标阈值规则（v1.5.2）**：显式指定 `--to` / 页面选定目标账号时不再拿自动阈值卡目标余额（余额偏低只在报告里温馨提示，尊重用户选择）；未指定目标时按 `--threshold`（缺省读 `relay_threshold`）从积分池临期优先里挑余额高于阈值的下一站。自动接力仍严格要求目标余额 > 阈值。
  - 迁移完成后写 `group_transfer_done=True` 并以 `follow_groups=False` 启动切换 worker，避免接力已迁移后又触发一次分组随迁。目标令牌刷新在 `_apply_switch` 内会再次串行复核。
  - **必须先向用户确认**：会处理对话并重启客户端（当前回应中断）；返回 `RELAY_SCHEDULED` 时分开说明「会话处理结果」与「稍后自动切号」，若返回 `RELAY_PARTIAL` 表示会话已处理但切号未排上（可在 Web「历史与恢复」点「仅重试切换」，不会重复迁移会话）。
- 自动接力（v1.5.2 起与手动接力共用 `_relay_handoff_core` 规则）：`... relay auto on [--threshold 30] [--every 5]` / `off` / `status`
  - **生效方式**：`config.json` 保存 `relay_auto` / `relay_threshold` / `relay_every_min` 后由守护进程每 20 秒热读生效；守护进程在运行时**绝不重启它**（避免脱离计划任务 `svchost.exe` 托管），也不调用 `schtasks`；仅当守护进程完全未运行时才兜底拉起并在 report 如实说明。
  - **1 分钟宽限期**：刚开启（False→True）或守护进程刚启动时，首次检查安排在约 **60 秒后**（`_relay_auto_tick_decision`），不会一打开开关就立即关客户端重启。
  - **交接与保护规则**：余额 ≤ 阈值时先在线预检目标令牌（未通过则跳过本次，0 写入 0 切号）；交接当前号全部本地对话（move）+ `trigger_relay` 分组（尊重 `mg_follow_relay`），**遇到分组 `pause`「先暂停问我」冲突会安全跳过本次**并记录状态，绝不硬搬硬盖；非分组对话的定时自动化默认不移交（组内单独显式开启的按组规则）。每次触发/跳过结果写入 `~/.workbuddy/toolbox/relay-auto.json`，面板「积分接力」卡实时展示最近记录。
  - 日志：`~/.workbuddy/toolbox/logs/daemon.log`。默认关闭；开启/关闭前必须向用户确认。
- 数据文件：`~/.workbuddy/toolbox/lineage.db`（sidecar 血缘/分组/批次账本，WAL 模式）、`recycle/`（回滚或补偿移入的克隆文件，可手动恢复）、`relay-last.json`、`backups/`。

## 6. 开机自启签到与派猫猫（Windows）

自 v1.6.6 起，`autostart` CLI 与 Web 面板「设置 → 通用 → 开机自启」完全统一：只使用 `WorkBuddyToolbox-Web`（Web 面板服务）和 `WorkBuddyToolbox-Daemon`（常驻守护）两个登录计划任务，不再创建第三套 `WorkBuddyToolbox-AutoCheckin` 任务，也不再写启动文件夹 VBS。

- 开启：`... autostart install`（注册或启用上述两个计划任务，允许电池供电、无执行时长强杀；若检测到旧版遗留的 `WorkBuddyToolbox-AutoCheckin` 或 VBS 启动脚本会一并清理；**不会杀掉当前正在运行的守护进程**，`--backend` 参数仅为兼容保留，统一走双计划任务）。
  - 后台守护按当前 `auto_checkin` / `travel_auto_enabled` 开关执行自动签到与派猫，派出后定时领取，并负责自动接力的定时检查。
- 状态：`... autostart status`（返回 `installed` / `enabled`（双核心任务均已注册且启用时为 true）、`core_tasks_installed`、`backend`（`task` / `legacy` / `none`）、`tasks`、`daemon_running` 等）。
- 关闭自启：`... autostart uninstall`（禁用上述两个计划任务的自启并清理旧版自启残留；**不会中断当前正在运行的面板与守护进程**，下次登录 Windows 不再自动启动）。
- 自启守护进程不消耗模型 Token；日志在 `~/.workbuddy/toolbox/logs/checkin.log`（守护进程日志 `daemon.log`）。
- 安装/关闭前先向用户确认。

## 7. 诊断

- `... doctor --online`：检查客户端运行时、凭据位置、Token 解密、绑定账号数、自启任务、签到接口连通性。
- 命令返回非 `ok` 时先读 `report` / `message` 并如实转述，不要自行猜测原因，也不要重试写操作。
- 完整错误码清单与处理方式见 [references/errors.md](references/errors.md)（`RUNTIME_NOT_FOUND`、`NO_AUTH`、`KEY_MISMATCH`、`DB_LOCKED`、`SNAPSHOT_EXPIRED`、`PRECHECK_UNVERIFIED`、`SNAPSHOT_WRITE_FAILED`、`SWITCH_VERIFY_FAILED`、`OAUTH_*`、`TARGET_LOW`、`TRAVEL_*` 等）；与安全相关的三个预检状态以「能力边界 → 必须遵守」为准。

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

